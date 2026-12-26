import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  ssl: config.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : undefined,
  max: 14,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => console.error('Unexpected PostgreSQL pool error:', err));

export async function writeAudit(
  clientOrPool: pg.Pool | pg.PoolClient,
  entry: {
    actorUserId?: string | null;
    action: string;
    entityType: string;
    entityId?: string | null;
    status?: string;
    severity?: 'info' | 'warning' | 'error';
    meta?: Record<string, unknown>;
  },
) {
  await clientOrPool.query(
    `INSERT INTO audit_events (actor_user_id, action, entity_type, entity_id, status, severity, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      entry.actorUserId ?? null,
      entry.action,
      entry.entityType,
      entry.entityId ?? null,
      entry.status ?? 'ok',
      entry.severity ?? 'info',
      JSON.stringify(entry.meta ?? {}),
    ],
  );
}

/** Normalises raw phone input to strict E.164 format (defaults 10-digit numbers to +91). */
export function normalizeE164(raw: string): string | null {
  const digits = raw.replace(/[^\d+]/g, '');
  if (!digits) return null;
  if (digits.startsWith('+')) {
    return /^\+[1-9]\d{7,14}$/.test(digits) ? digits : null;
  }
  if (/^\d{10}$/.test(digits)) return `+91${digits}`;
  if (/^[1-9]\d{7,14}$/.test(digits)) return `+${digits}`;
  return null;
}
