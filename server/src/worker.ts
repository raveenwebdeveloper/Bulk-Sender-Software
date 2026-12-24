import type { Server as SocketServer } from 'socket.io';
import { config } from './config.js';
import { pool, writeAudit } from './db.js';
import { waAdapter } from './wa-adapter.js';

let timer: NodeJS.Timeout | null = null;
let ticking = false;

interface LeasedRow {
  id: string;
  campaign_id: string;
  owner_user_id: string;
  phone_e164: string;
  rendered_text: string;
  attachment_key: string | null;
  attempts: number;
  max_retries: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runQueueTick(io: SocketServer) {
  if (ticking) return;
  ticking = true;
  try {
    // Recover expired leases from crashed workers automatically (AC-10)
    await pool.query(
      `UPDATE campaign_messages SET status = 'queued', lease_until = NULL
       WHERE status = 'sending' AND lease_until < now()`,
    );

    const client = await pool.connect();
    let leased: LeasedRow[] = [];
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<LeasedRow>(
        `WITH picked AS (
           SELECT cm.id
           FROM campaign_messages cm
           JOIN campaigns c ON c.id = cm.campaign_id
           WHERE cm.status = 'queued' AND c.status = 'running'
           ORDER BY cm.id ASC
           FOR UPDATE OF cm SKIP LOCKED
           LIMIT $1
         )
         UPDATE campaign_messages cm
         SET status = 'sending',
             lease_until = now() + interval '2 minutes',
             attempts = cm.attempts + 1
         FROM picked, campaigns c
         WHERE cm.id = picked.id AND c.id = cm.campaign_id
         RETURNING cm.id::text, cm.campaign_id, c.owner_user_id, cm.phone_e164,
                   cm.rendered_text, c.attachment_key, cm.attempts, c.max_retries`,
        [config.WORKER_BATCH_SIZE],
      );
      leased = rows;
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const touchedCampaigns = new Map<string, string>();
    for (const row of leased) {
      touchedCampaigns.set(row.campaign_id, row.owner_user_id);

      // Re-check global opt-out suppression immediately before every dispatch (AC-06)
      const suppressed = await pool.query('SELECT 1 FROM opt_out_suppression WHERE phone_e164 = $1', [row.phone_e164]);
      if (suppressed.rowCount) {
        await pool.query(
          `UPDATE campaign_messages SET status = 'skipped', last_error = 'OPT_OUT_SUPPRESSED', lease_until = NULL WHERE id = $1`,
          [row.id],
        );
        continue;
      }

      const result = await waAdapter.send({
        ownerUserId: row.owner_user_id,
        toE164: row.phone_e164,
        text: row.rendered_text,
        attachmentKey: row.attachment_key,
      });

      if (result.ok) {
        await pool.query(
          `UPDATE campaign_messages SET status = 'sent', sent_at = now(), last_error = NULL, lease_until = NULL WHERE id = $1`,
          [row.id],
        );
      } else {
        const finalStatus = row.attempts <= row.max_retries ? 'queued' : 'failed';
        await pool.query(
          `UPDATE campaign_messages SET status = $2, last_error = $3, lease_until = NULL WHERE id = $1`,
          [row.id, finalStatus, result.error ?? 'SEND_FAILED'],
        );
      }

      await sleep(config.WORKER_DELAY_MS);
    }

    // Check completed campaigns & emit live Socket.IO progress
    for (const [campaignId, ownerUserId] of touchedCampaigns) {
      const counts = await pool.query<{
        total: number; queued: number; sending: number; sent: number; failed: number; skipped: number;
      }>(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE status = 'queued')::int AS queued,
                count(*) FILTER (WHERE status = 'sending')::int AS sending,
                count(*) FILTER (WHERE status = 'sent')::int AS sent,
                count(*) FILTER (WHERE status = 'failed')::int AS failed,
                count(*) FILTER (WHERE status = 'skipped')::int AS skipped
         FROM campaign_messages WHERE campaign_id = $1`,
        [campaignId],
      );
      const t = counts.rows[0];
      if (t.queued === 0 && t.sending === 0) {
        await pool.query(
          `UPDATE campaigns SET status = 'completed', updated_at = now() WHERE id = $1 AND status = 'running'`,
          [campaignId],
        );
      }
      io.to(ownerUserId).emit('campaign:progress', { campaignId, totals: t });
    }
  } catch (err) {
    console.error('Campaign worker tick error:', err);
  } finally {
    ticking = false;
  }
}

export function startCampaignWorker(io: SocketServer) {
  if (timer) return;
  timer = setInterval(() => void runQueueTick(io), 1500);
}

export async function runRetentionCleanup() {
  try {
    const expired = await pool.query('DELETE FROM app_sessions WHERE expires_at <= now()');
    const oldAudit = await pool.query(
      `DELETE FROM audit_events WHERE created_at < now() - ($1::int || ' days')::interval`,
      [config.RETENTION_DAYS],
    );
    await writeAudit(pool, {
      action: 'system.retention_cleanup',
      entityType: 'system',
      meta: { expiredSessions: expired.rowCount ?? 0, prunedAudit: oldAudit.rowCount ?? 0 },
    });
  } catch (err) {
    console.error('Retention cleanup error:', err);
  }
}
