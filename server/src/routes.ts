import { Router } from 'express';
import argon2 from 'argon2';
import rateLimit from 'express-rate-limit';
import * as XLSX from 'xlsx';
import { PDFParse } from 'pdf-parse';
import { z } from 'zod';
import { config } from './config.js';
import { normalizeE164, pool, writeAudit } from './db.js';
import { SESSION_COOKIE, hashToken, newOpaqueToken, requireAuth, requireRole, type BswRole } from './auth.js';
import { readMedia, saveValidatedBuffer, saveValidatedMedia } from './media.js';
import { waAdapter } from './wa-adapter.js';

export const router = Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too_many_requests' },
});

const uuidSchema = z.string().uuid();

const renderTemplate = (tpl: string, name: string) => tpl.replaceAll('{{name}}', name || 'there');

router.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({ status: 'ok', service: 'bulk-sender-api', db: 'connected', adapter: waAdapter.mode });
  } catch {
    return res.status(503).json({ status: 'degraded', service: 'bulk-sender-api', db: 'disconnected' });
  }
});

/* ==================== AUTH (HTTP-only Cookie; ZERO localStorage JWT) ==================== */
router.post('/auth/login', authLimiter, async (req, res, next) => {
  try {
    const body = z.object({ email: z.string().email(), password: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_input' });

    const { rows } = await pool.query<{
      id: string; email: string; display_name: string; password_hash: string; role: BswRole; daily_limit: number; is_enabled: boolean;
    }>('SELECT id, email, display_name, password_hash, role, daily_limit, is_enabled FROM users WHERE email = $1', [body.data.email.toLowerCase().trim()]);

    const u = rows[0];
    if (!u || !u.is_enabled || !(await argon2.verify(u.password_hash, body.data.password))) {
      return res.status(401).json({ error: 'invalid_credentials' });
    }
    const token = newOpaqueToken();
    const expiresAt = new Date(Date.now() + config.SESSION_TTL_HOURS * 60 * 60 * 1000);
    await pool.query('INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [hashToken(token), u.id, expiresAt]);
    await writeAudit(pool, { actorUserId: u.id, action: 'auth.login', entityType: 'user', entityId: u.id });

    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: config.COOKIE_SAME_SITE,
      secure: config.NODE_ENV === 'production',
      path: '/',
      maxAge: config.SESSION_TTL_HOURS * 60 * 60 * 1000,
    });
    return res.json({ user: { id: u.id, email: u.email, displayName: u.display_name, role: u.role, dailyLimit: u.daily_limit } });
  } catch (err) {
    return next(err);
  }
});

router.post('/auth/logout', async (req, res, next) => {
  try {
    const token = req.cookies?.[SESSION_COOKIE] as string | undefined;
    if (token) await pool.query('DELETE FROM app_sessions WHERE token_hash = $1', [hashToken(token)]);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

router.get('/auth/me', requireAuth, (req, res) => {
  return res.json({ user: req.user });
});

/* ==================== PROTECTED MEDIA (AC-04: Auth-Gated, nosniff, ≤ 20 MB) ==================== */
router.post('/media', requireAuth, async (req, res, next) => {
  try {
    let saved;
    if (Buffer.isBuffer(req.body)) {
      const origName = String(req.headers['x-file-name'] || 'upload');
      saved = await saveValidatedBuffer(req.body, origName);
    } else {
      const body = z.object({
        imageDataUrl: z.string().min(10).optional(),
        dataUrl: z.string().min(10).optional(),
        fileName: z.string().max(180).optional(),
      }).safeParse(req.body);
      if (!body.success) return res.status(400).json({ error: 'invalid_input' });
      const payload = body.data.dataUrl || body.data.imageDataUrl;
      if (!payload) return res.status(400).json({ error: 'file_required' });
      saved = await saveValidatedMedia(payload, body.data.fileName || '');
    }
    await pool.query(
      'INSERT INTO media_assets (media_key, owner_user_id, mime_type, size_bytes) VALUES ($1, $2, $3, $4)',
      [saved.key, req.user!.id, saved.mime, saved.size],
    );
    await writeAudit(pool, { actorUserId: req.user!.id, action: 'media.uploaded', entityType: 'media', entityId: saved.key, meta: { size: saved.size, kind: saved.kind, fileName: saved.fileName } });
    return res.status(201).json({ key: saved.key, url: `/api/media/${saved.key}`, mime: saved.mime, size: saved.size, kind: saved.kind, fileName: saved.fileName });
  } catch (err) {
    const msg = (err as Error).message;
    if (msg === 'INVALID_MEDIA_SIZE') {
      return res.status(400).json({ error: 'FILE_TOO_LARGE', message: 'File must be between 1 byte and 20 MB.' });
    }
    if (msg === 'UNSUPPORTED_MEDIA_MAGIC') {
      return res.status(400).json({ error: 'UNSUPPORTED_FILE_TYPE', message: 'Allowed: Images (JPG/PNG/WebP), Videos (MP4/WebM/MOV), PDF, DOC/DOCX, XLS/XLSX, CSV, TXT.' });
    }
    return next(err);
  }
});

router.get('/media/:key', requireAuth, async (req, res, next) => {
  try {
    const meta = await pool.query<{ owner_user_id: string }>('SELECT owner_user_id FROM media_assets WHERE media_key = $1', [req.params.key]);
    if (!meta.rowCount) return res.status(404).json({ error: 'not_found' });
    if (req.user!.role !== 'owner' && meta.rows[0].owner_user_id !== req.user!.id) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const file = await readMedia(req.params.key);
    if (!file) return res.status(404).json({ error: 'not_found' });
    res.setHeader('Content-Type', file.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(file.buf);
  } catch (err) {
    return next(err);
  }
});

/* ==================== CONTACT GROUPS & OPT-OUT SUPPRESSION ==================== */
router.get('/groups', requireAuth, async (req, res, next) => {
  try {
    const isOwner = req.user!.role === 'owner';
    const { rows } = await pool.query(
      `SELECT g.id, g.name, g.description, g.created_at AS "createdAt",
              (SELECT count(*)::int FROM contacts c WHERE c.group_id = g.id) AS "contactCount"
       FROM contact_groups g
       ${isOwner ? '' : 'WHERE g.owner_user_id = $1'}
       ORDER BY g.created_at DESC`,
      isOwner ? [] : [req.user!.id],
    );
    return res.json({ groups: rows });
  } catch (err) {
    return next(err);
  }
});

router.post('/groups', requireAuth, async (req, res, next) => {
  try {
    const body = z.object({
      name: z.string().trim().min(1).max(120),
      description: z.string().trim().max(300).default(''),
    }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_input' });
    const { rows } = await pool.query(
      `INSERT INTO contact_groups (owner_user_id, name, description)
       VALUES ($1, $2, $3)
       RETURNING id, name, description, created_at AS "createdAt"`,
      [req.user!.id, body.data.name, body.data.description],
    );
    return res.status(201).json({ group: rows[0] });
  } catch (err) {
    return next(err);
  }
});

router.get('/groups/:id/contacts', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const own = await pool.query<{ owner_user_id: string }>('SELECT owner_user_id FROM contact_groups WHERE id = $1', [req.params.id]);
    if (!own.rowCount) return res.status(404).json({ error: 'not_found' });
    if (req.user!.role !== 'owner' && own.rows[0].owner_user_id !== req.user!.id) return res.status(403).json({ error: 'forbidden' });

    const { rows } = await pool.query(
      `SELECT c.id, c.phone_e164 AS "phoneE164", c.name,
              EXISTS(SELECT 1 FROM opt_out_suppression o WHERE o.phone_e164 = c.phone_e164) AS "isOptedOut"
       FROM contacts c WHERE c.group_id = $1 ORDER BY c.created_at DESC LIMIT 500`,
      [req.params.id],
    );
    return res.json({ contacts: rows });
  } catch (err) {
    return next(err);
  }
});

/* ==================== CONTACT PARSER HELPER (CSV / TXT / XLSX / PDF) ==================== */
function extractContactsFromText(text: string): { phone: string; name: string }[] {
  const out: { phone: string; name: string }[] = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let pendingName = '';

  for (const line of lines) {
    // Find ALL phone-like sequences on the line (handles tables, spaces, dashes, +91)
    const matches = [...line.matchAll(/(?:\+?\d[\d\s\-()]{8,18}\d)/g)];
    if (!matches.length) {
      // Remember likely name line (contains letters, skip pure headers/numbers)
      if (/[A-Za-z\u0900-\u097F]{2,}/.test(line) && !/^(name|phone|mobile|number|contact|s\.?\s*no|sr\.?\s*no|list|page)\b/i.test(line)) {
        pendingName = line.replace(/^[\d.)\-:\s]+/, '').trim().slice(0, 120);
      }
      continue;
    }

    if (matches.length === 1) {
      const m = matches[0];
      const rawPhone = m[0].replace(/[^\d+]/g, '');
      if (rawPhone.replace(/\D/g, '').length >= 10) {
        let name = line
          .replace(m[0], '')
          .replace(/^\d+[.)\s\-|,:]+/, '')
          .replace(/^[,;\s|\-:]+|[,;\s|\-:]+$/g, '')
          .trim();
        if (!name && pendingName) name = pendingName;
        pendingName = '';
        out.push({ phone: rawPhone, name: name.slice(0, 120) });
      }
    } else {
      for (const m of matches) {
        const rawPhone = m[0].replace(/[^\d+]/g, '');
        if (rawPhone.replace(/\D/g, '').length >= 10) {
          out.push({ phone: rawPhone, name: '' });
        }
      }
      pendingName = '';
    }
  }
  return out;
}

async function extractContactsFromFile(buf: Buffer, fileName: string): Promise<{ phone: string; name: string }[]> {
  const ext = fileName.toLowerCase().split('.').pop() || '';
  if (ext === 'pdf') {
    const parser = new PDFParse({ data: new Uint8Array(buf) });
    const parsed = await parser.getText();
    await parser.destroy().catch(() => {});
    return extractContactsFromText(parsed.text || '');
  }
  if (ext === 'xlsx' || ext === 'xls') {
    const wb = XLSX.read(buf, { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    if (!sheet) return [];
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
    const out: { phone: string; name: string }[] = [];
    for (const row of rows) {
      const entries = Object.entries(row);
      const phoneEntry = entries.find(([k]) => /phone|mobile|number|contact|whatsapp|tel/i.test(k));
      const nameEntry = entries.find(([k]) => /name|person|customer|client/i.test(k));
      if (phoneEntry) {
        out.push({ phone: String(phoneEntry[1] ?? ''), name: String(nameEntry?.[1] ?? '').trim() });
      } else {
        out.push(...extractContactsFromText(entries.map(([, v]) => String(v)).join(' ')));
      }
    }
    return out;
  }
  return extractContactsFromText(buf.toString('utf8'));
}

async function insertContactsIntoGroup(groupId: string, list: { phone: string; name: string }[]) {
  let imported = 0;
  let invalid = 0;
  let duplicates = 0;
  for (const r of list) {
    const e164 = normalizeE164(r.phone);
    if (!e164) { invalid++; continue; }
    const ins = await pool.query(
      `INSERT INTO contacts (group_id, phone_e164, name) VALUES ($1, $2, $3)
       ON CONFLICT (group_id, phone_e164) DO NOTHING`,
      [groupId, e164, (r.name || '').slice(0, 120)],
    );
    if (ins.rowCount) imported++;
    else duplicates++;
  }
  return { imported, invalid, duplicates };
}

router.patch('/groups/:id', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const body = z.object({ name: z.string().trim().min(1).max(120) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_input' });
    const own = await pool.query<{ owner_user_id: string }>('SELECT owner_user_id FROM contact_groups WHERE id = $1', [req.params.id]);
    if (!own.rowCount) return res.status(404).json({ error: 'not_found' });
    if (req.user!.role !== 'owner' && own.rows[0].owner_user_id !== req.user!.id) return res.status(403).json({ error: 'forbidden' });
    const { rows } = await pool.query(
      'UPDATE contact_groups SET name = $2 WHERE id = $1 RETURNING id, name, description',
      [req.params.id, body.data.name],
    );
    return res.json({ group: rows[0] });
  } catch (err) {
    return next(err);
  }
});

router.delete('/groups/:id', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const own = await pool.query<{ owner_user_id: string }>('SELECT owner_user_id FROM contact_groups WHERE id = $1', [req.params.id]);
    if (!own.rowCount) return res.status(404).json({ error: 'not_found' });
    if (req.user!.role !== 'owner' && own.rows[0].owner_user_id !== req.user!.id) return res.status(403).json({ error: 'forbidden' });
    await pool.query('DELETE FROM contact_groups WHERE id = $1', [req.params.id]);
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

router.post('/groups/:id/contacts', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const body = z.object({
      name: z.string().trim().max(120).default(''),
      phone: z.string().trim().min(7).max(24),
    }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_input' });

    const own = await pool.query<{ owner_user_id: string }>('SELECT owner_user_id FROM contact_groups WHERE id = $1', [req.params.id]);
    if (!own.rowCount) return res.status(404).json({ error: 'not_found' });
    if (req.user!.role !== 'owner' && own.rows[0].owner_user_id !== req.user!.id) return res.status(403).json({ error: 'forbidden' });

    const e164 = normalizeE164(body.data.phone);
    if (!e164) return res.status(400).json({ error: 'invalid_phone' });

    const ins = await pool.query(
      `INSERT INTO contacts (group_id, phone_e164, name) VALUES ($1, $2, $3)
       ON CONFLICT (group_id, phone_e164) DO NOTHING
       RETURNING id, phone_e164 AS "phoneE164", name`,
      [req.params.id, e164, body.data.name],
    );
    if (!ins.rowCount) return res.status(409).json({ error: 'duplicate_contact' });
    return res.status(201).json({ contact: { ...ins.rows[0], isOptedOut: false } });
  } catch (err) {
    return next(err);
  }
});

router.delete('/groups/:id/contacts/:contactId', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success || !uuidSchema.safeParse(req.params.contactId).success) {
      return res.status(400).json({ error: 'invalid_id' });
    }
    const own = await pool.query<{ owner_user_id: string }>('SELECT owner_user_id FROM contact_groups WHERE id = $1', [req.params.id]);
    if (!own.rowCount) return res.status(404).json({ error: 'not_found' });
    if (req.user!.role !== 'owner' && own.rows[0].owner_user_id !== req.user!.id) return res.status(403).json({ error: 'forbidden' });
    await pool.query('DELETE FROM contacts WHERE id = $1 AND group_id = $2', [req.params.contactId, req.params.id]);
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

router.post('/groups/import-file-new', requireAuth, async (req, res, next) => {
  try {
    const body = z.object({
      groupName: z.string().trim().min(1).max(120),
      fileName: z.string().min(1).max(180),
      dataUrl: z.string().min(10),
    }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_input' });

    const m = body.data.dataUrl.match(/^data:[^;]+;base64,([A-Za-z0-9+/=\s]+)$/);
    const buf = Buffer.from(m ? m[1] : body.data.dataUrl, 'base64');
    if (!buf.length || buf.length > 20 * 1024 * 1024) return res.status(400).json({ error: 'FILE_TOO_LARGE' });

    const extracted = await extractContactsFromFile(buf, body.data.fileName);
    const gRes = await pool.query<{ id: string; name: string; description: string }>(
      `INSERT INTO contact_groups (owner_user_id, name, description)
       VALUES ($1, $2, $3) RETURNING id, name, description`,
      [req.user!.id, body.data.groupName, `Imported from ${body.data.fileName}`],
    );
    const stats = await insertContactsIntoGroup(gRes.rows[0].id, extracted);
    await writeAudit(pool, { actorUserId: req.user!.id, action: 'group.imported_from_file', entityType: 'contact_group', entityId: gRes.rows[0].id, meta: { fileName: body.data.fileName, ...stats } });
    return res.status(201).json({ group: { ...gRes.rows[0], contactCount: stats.imported }, ...stats });
  } catch (err) {
    return next(err);
  }
});

router.post('/groups/:id/import-file', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const body = z.object({
      fileName: z.string().min(1).max(180),
      dataUrl: z.string().min(10),
    }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_input' });

    const own = await pool.query<{ owner_user_id: string }>('SELECT owner_user_id FROM contact_groups WHERE id = $1', [req.params.id]);
    if (!own.rowCount) return res.status(404).json({ error: 'not_found' });
    if (req.user!.role !== 'owner' && own.rows[0].owner_user_id !== req.user!.id) return res.status(403).json({ error: 'forbidden' });

    const m = body.data.dataUrl.match(/^data:[^;]+;base64,([A-Za-z0-9+/=\s]+)$/);
    const buf = Buffer.from(m ? m[1] : body.data.dataUrl, 'base64');
    if (!buf.length || buf.length > 20 * 1024 * 1024) return res.status(400).json({ error: 'FILE_TOO_LARGE' });

    const extracted = await extractContactsFromFile(buf, body.data.fileName);
    const stats = await insertContactsIntoGroup(req.params.id, extracted);
    await writeAudit(pool, { actorUserId: req.user!.id, action: 'contacts.imported_file', entityType: 'contact_group', entityId: req.params.id, meta: { fileName: body.data.fileName, ...stats } });
    return res.json(stats);
  } catch (err) {
    return next(err);
  }
});

router.post('/groups/:id/import', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const body = z.object({
      rows: z.array(z.object({ phone: z.string(), name: z.string().optional() })).max(5000).optional(),
      csvText: z.string().max(2_000_000).optional(),
    }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_input' });

    const own = await pool.query<{ owner_user_id: string }>('SELECT owner_user_id FROM contact_groups WHERE id = $1', [req.params.id]);
    if (!own.rowCount) return res.status(404).json({ error: 'not_found' });
    if (req.user!.role !== 'owner' && own.rows[0].owner_user_id !== req.user!.id) return res.status(403).json({ error: 'forbidden' });

    const parsedRows: { phone: string; name: string }[] = [];
    if (body.data.rows) {
      for (const r of body.data.rows) parsedRows.push({ phone: r.phone, name: r.name ?? '' });
    }
    if (body.data.csvText) {
      parsedRows.push(...extractContactsFromText(body.data.csvText));
    }

    const stats = await insertContactsIntoGroup(req.params.id, parsedRows);
    await writeAudit(pool, { actorUserId: req.user!.id, action: 'contacts.imported', entityType: 'contact_group', entityId: req.params.id, meta: stats });
    return res.json(stats);
  } catch (err) {
    return next(err);
  }
});

router.get('/suppression', requireAuth, async (_req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT phone_e164 AS "phoneE164", reason, created_at AS "createdAt" FROM opt_out_suppression ORDER BY created_at DESC LIMIT 500');
    return res.json({ list: rows });
  } catch (err) {
    return next(err);
  }
});

router.post('/suppression', requireAuth, async (req, res, next) => {
  try {
    const body = z.object({ phone: z.string(), reason: z.string().trim().max(120).default('user_opt_out') }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_input' });
    const e164 = normalizeE164(body.data.phone);
    if (!e164) return res.status(400).json({ error: 'invalid_phone' });
    await pool.query(
      `INSERT INTO opt_out_suppression (phone_e164, reason, added_by) VALUES ($1, $2, $3)
       ON CONFLICT (phone_e164) DO UPDATE SET reason = EXCLUDED.reason`,
      [e164, body.data.reason, req.user!.id],
    );
    await writeAudit(pool, { actorUserId: req.user!.id, action: 'suppression.added', entityType: 'opt_out', entityId: e164 });
    return res.status(201).json({ phoneE164: e164 });
  } catch (err) {
    return next(err);
  }
});

router.delete('/suppression/:phone', requireAuth, requireRole('owner'), async (req, res, next) => {
  try {
    await pool.query('DELETE FROM opt_out_suppression WHERE phone_e164 = $1', [req.params.phone]);
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

/* ==================== WHATSAPP ADAPTER (No legacy /api/whatsapp alias) ==================== */
router.get('/wa-session', requireAuth, async (req, res, next) => {
  try {
    const session = await waAdapter.getState(req.user!.id);
    return res.json({ session });
  } catch (err) {
    return next(err);
  }
});

router.post('/wa-session/connect', requireAuth, async (req, res, next) => {
  try {
    const session = await waAdapter.requestPairing(req.user!.id);
    await writeAudit(pool, { actorUserId: req.user!.id, action: 'wa.pairing_requested', entityType: 'wa_session', entityId: req.user!.id, meta: { mode: session.adapterMode } });
    return res.json({ session });
  } catch (err) {
    return next(err);
  }
});

router.post('/wa-session/disconnect', requireAuth, async (req, res, next) => {
  try {
    await waAdapter.disconnect(req.user!.id);
    await writeAudit(pool, { actorUserId: req.user!.id, action: 'wa.disconnected', entityType: 'wa_session', entityId: req.user!.id });
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

/* ==================== CAMPAIGNS (MOUNTED AT /api/campaigns; AC-01, AC-05, AC-06) ==================== */
async function loadCampaignWithTotals(id: string) {
  const { rows } = await pool.query(
    `SELECT c.id, c.owner_user_id AS "ownerUserId", c.group_id AS "groupId", c.name,
            c.message_template AS "messageTemplate", c.attachment_key AS "attachmentKey",
            c.status, c.max_per_minute AS "maxPerMinute", c.max_retries AS "maxRetries",
            c.created_at AS "createdAt",
            (SELECT json_build_object(
              'total', count(*)::int,
              'queued', count(*) FILTER (WHERE cm.status = 'queued')::int,
              'sending', count(*) FILTER (WHERE cm.status = 'sending')::int,
              'sent', count(*) FILTER (WHERE cm.status = 'sent')::int,
              'failed', count(*) FILTER (WHERE cm.status = 'failed')::int,
              'skipped', count(*) FILTER (WHERE cm.status = 'skipped')::int
            ) FROM campaign_messages cm WHERE cm.campaign_id = c.id) AS totals
     FROM campaigns c WHERE c.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

router.get('/campaigns', requireAuth, async (req, res, next) => {
  try {
    const isOwner = req.user!.role === 'owner';
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.message_template AS "messageTemplate", c.attachment_key AS "attachmentKey",
              c.status, c.max_per_minute AS "maxPerMinute", c.max_retries AS "maxRetries",
              c.created_at AS "createdAt",
              (SELECT json_build_object(
                'total', count(*)::int,
                'queued', count(*) FILTER (WHERE cm.status = 'queued')::int,
                'sending', count(*) FILTER (WHERE cm.status = 'sending')::int,
                'sent', count(*) FILTER (WHERE cm.status = 'sent')::int,
                'failed', count(*) FILTER (WHERE cm.status = 'failed')::int,
                'skipped', count(*) FILTER (WHERE cm.status = 'skipped')::int
              ) FROM campaign_messages cm WHERE cm.campaign_id = c.id) AS totals
       FROM campaigns c
       ${isOwner ? '' : 'WHERE c.owner_user_id = $1'}
       ORDER BY c.created_at DESC`,
      isOwner ? [] : [req.user!.id],
    );
    return res.json({ campaigns: rows });
  } catch (err) {
    return next(err);
  }
});

router.post('/campaigns', requireAuth, async (req, res, next) => {
  try {
    const body = z.object({
      name: z.string().trim().min(1).max(150),
      messageTemplate: z.string().trim().min(1).max(4000),
      groupId: z.string().uuid().optional().nullable(),
      attachmentKey: z.string().optional().nullable(),
      maxPerMinute: z.coerce.number().int().min(1).max(120).default(20),
      maxRetries: z.coerce.number().int().min(0).max(10).default(3),
      recipients: z.array(z.object({ phone: z.string(), name: z.string().optional() })).max(5000).optional(),
    }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_input', details: body.error.flatten() });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO campaigns (owner_user_id, group_id, name, message_template, attachment_key, max_per_minute, max_retries)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [
          req.user!.id,
          body.data.groupId ?? null,
          body.data.name,
          body.data.messageTemplate,
          body.data.attachmentKey ?? null,
          body.data.maxPerMinute,
          body.data.maxRetries,
        ],
      );
      const campaignId = rows[0].id;

      // Enqueue from group or inline recipients while applying opt-out suppression immediately!
      const rawRecipients: { phone: string; name: string }[] = [];
      if (body.data.groupId) {
        const gc = await client.query<{ phone_e164: string; name: string }>(
          'SELECT phone_e164, name FROM contacts WHERE group_id = $1',
          [body.data.groupId],
        );
        for (const r of gc.rows) rawRecipients.push({ phone: r.phone_e164, name: r.name });
      }
      if (body.data.recipients) {
        for (const r of body.data.recipients) {
          const e = normalizeE164(r.phone);
          if (e) rawRecipients.push({ phone: e, name: r.name ?? '' });
        }
      }

      for (const r of rawRecipients) {
        const sup = await client.query('SELECT 1 FROM opt_out_suppression WHERE phone_e164 = $1', [r.phone]);
        const status = sup.rowCount ? 'skipped' : 'queued';
        await client.query(
          `INSERT INTO campaign_messages (campaign_id, phone_e164, recipient_name, rendered_text, status, last_error)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (campaign_id, phone_e164) DO NOTHING`,
          [campaignId, r.phone, r.name, renderTemplate(body.data.messageTemplate, r.name), status, sup.rowCount ? 'OPT_OUT_SUPPRESSED' : null],
        );
      }

      await writeAudit(client, { actorUserId: req.user!.id, action: 'campaign.created', entityType: 'campaign', entityId: campaignId });
      await client.query('COMMIT');
      return res.status(201).json({ campaign: await loadCampaignWithTotals(campaignId) });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    return next(err);
  }
});

router.post('/campaigns/:id/:action(start|pause|stop)', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const statusMap: Record<string, string> = { start: 'running', pause: 'paused', stop: 'stopped' };
    const nextStatus = statusMap[req.params.action];
    const isOwner = req.user!.role === 'owner';
    const { rowCount } = await pool.query(
      `UPDATE campaigns SET status = $2, updated_at = now()
       WHERE id = $1 ${isOwner ? '' : 'AND owner_user_id = $3'}`,
      isOwner ? [req.params.id, nextStatus] : [req.params.id, nextStatus, req.user!.id],
    );
    if (!rowCount) return res.status(404).json({ error: 'not_found' });
    await writeAudit(pool, { actorUserId: req.user!.id, action: `campaign.${req.params.action}`, entityType: 'campaign', entityId: req.params.id });
    return res.json({ campaign: await loadCampaignWithTotals(req.params.id) });
  } catch (err) {
    return next(err);
  }
});

// Failed-only rerun (AC-05: already-sent rows never duplicated!)
router.post('/campaigns/:id/rerun', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const isOwner = req.user!.role === 'owner';
    const own = await pool.query<{ owner_user_id: string }>('SELECT owner_user_id FROM campaigns WHERE id = $1', [req.params.id]);
    if (!own.rowCount) return res.status(404).json({ error: 'not_found' });
    if (!isOwner && own.rows[0].owner_user_id !== req.user!.id) return res.status(403).json({ error: 'forbidden' });

    const reset = await pool.query(
      `UPDATE campaign_messages SET status = 'queued', attempts = 0, last_error = NULL, lease_until = NULL
       WHERE campaign_id = $1 AND status = 'failed'`,
      [req.params.id],
    );
    if (reset.rowCount) {
      await pool.query(`UPDATE campaigns SET status = 'running', updated_at = now() WHERE id = $1`, [req.params.id]);
    }
    await writeAudit(pool, { actorUserId: req.user!.id, action: 'campaign.rerun_failed', entityType: 'campaign', entityId: req.params.id, meta: { requeued: reset.rowCount ?? 0 } });
    return res.json({ requeued: reset.rowCount ?? 0, campaign: await loadCampaignWithTotals(req.params.id) });
  } catch (err) {
    return next(err);
  }
});

router.get('/campaigns/:id', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const campaign = await loadCampaignWithTotals(req.params.id);
    if (!campaign) return res.status(404).json({ error: 'not_found' });
    if (req.user!.role !== 'owner' && campaign.ownerUserId !== req.user!.id) return res.status(403).json({ error: 'forbidden' });
    const msgs = await pool.query(
      `SELECT phone_e164 AS "phone", recipient_name AS "name", status FROM campaign_messages WHERE campaign_id = $1 ORDER BY id ASC`,
      [req.params.id],
    );
    return res.json({ campaign, recipients: msgs.rows });
  } catch (err) {
    return next(err);
  }
});

router.delete('/campaigns/:id', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const isOwner = req.user!.role === 'owner';
    const { rowCount } = await pool.query(
      `DELETE FROM campaigns WHERE id = $1 ${isOwner ? '' : 'AND owner_user_id = $2'}`,
      isOwner ? [req.params.id] : [req.params.id, req.user!.id],
    );
    if (!rowCount) return res.status(404).json({ error: 'not_found' });
    await writeAudit(pool, { actorUserId: req.user!.id, action: 'campaign.deleted', entityType: 'campaign', entityId: req.params.id });
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

router.get('/campaigns/:id/messages', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const { rows } = await pool.query(
      `SELECT id::text, phone_e164 AS "phoneE164", recipient_name AS "recipientName",
              status, attempts, last_error AS "lastError", sent_at AS "sentAt"
       FROM campaign_messages WHERE campaign_id = $1 ORDER BY id ASC LIMIT 500`,
      [req.params.id],
    );
    return res.json({ messages: rows });
  } catch (err) {
    return next(err);
  }
});

router.get('/campaigns/:id/export.csv', requireAuth, async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const { rows } = await pool.query<{ phone_e164: string; recipient_name: string; status: string; attempts: number; last_error: string | null; sent_at: Date | null }>(
      `SELECT phone_e164, recipient_name, status, attempts, last_error, sent_at
       FROM campaign_messages WHERE campaign_id = $1 ORDER BY id ASC`,
      [req.params.id],
    );
    const esc = (v: unknown) => `"${String(v ?? '').replaceAll('"', '""')}"`;
    const csv = [
      'phone_e164,recipient_name,status,attempts,last_error,sent_at',
      ...rows.map((r) => [r.phone_e164, r.recipient_name, r.status, r.attempts, r.last_error ?? '', r.sent_at?.toISOString() ?? ''].map(esc).join(',')),
    ].join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="campaign-${req.params.id.slice(0, 8)}.csv"`);
    return res.send(csv);
  } catch (err) {
    return next(err);
  }
});

/* ==================== OWNER: OPERATORS, ANALYTICS & AUDIT ==================== */
router.get('/admin/analytics', requireAuth, requireRole('owner'), async (_req, res, next) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        (SELECT count(*)::int FROM users) AS "totalUsers",
        (SELECT count(*)::int FROM users WHERE online = true) AS "onlineUsers",
        (SELECT count(*)::int FROM campaigns) AS "totalCampaigns",
        (SELECT count(*)::int FROM campaign_messages WHERE status = 'sent') AS "sentMessages",
        (SELECT count(*)::int FROM campaign_messages WHERE status = 'failed') AS "failedMessages",
        (SELECT count(*)::int FROM campaign_messages WHERE status = 'skipped') AS "skippedMessages",
        (SELECT count(*)::int FROM opt_out_suppression) AS "optOutCount"
    `);
    return res.json({ kpis: rows[0] });
  } catch (err) {
    return next(err);
  }
});

router.get('/admin/operators', requireAuth, requireRole('owner'), async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, email, display_name AS "displayName", role, daily_limit AS "dailyLimit",
              online, last_seen_at AS "lastSeenAt", is_enabled AS "isEnabled"
       FROM users ORDER BY created_at DESC`,
    );
    return res.json({ operators: rows });
  } catch (err) {
    return next(err);
  }
});

router.post('/admin/operators', requireAuth, requireRole('owner'), async (req, res, next) => {
  try {
    const body = z.object({
      email: z.string().email(),
      displayName: z.string().trim().min(2).max(120),
      password: z.string().min(8).max(200),
      role: z.enum(['owner', 'operator']).default('operator'),
      dailyLimit: z.coerce.number().int().min(1).max(100_000).default(500),
    }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_input' });
    const hash = await argon2.hash(body.data.password, { type: argon2.argon2id });
    const { rows } = await pool.query(
      `INSERT INTO users (email, display_name, password_hash, role, daily_limit)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, email, display_name AS "displayName", role, daily_limit AS "dailyLimit", online`,
      [body.data.email.toLowerCase().trim(), body.data.displayName, hash, body.data.role, body.data.dailyLimit],
    );
    await writeAudit(pool, { actorUserId: req.user!.id, action: 'operator.provisioned', entityType: 'user', entityId: rows[0].id });
    return res.status(201).json({ operator: rows[0] });
  } catch (err: unknown) {
    if ((err as { code?: string }).code === '23505') return res.status(409).json({ error: 'email_exists' });
    return next(err);
  }
});

router.patch('/admin/operators/:id/reset-password', requireAuth, requireRole('owner'), async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    const body = z.object({ newPassword: z.string().min(8).max(200) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_input', message: 'Password must be at least 8 characters.' });

    const hash = await argon2.hash(body.data.newPassword, { type: argon2.argon2id });
    const { rowCount } = await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [req.params.id, hash]);
    if (!rowCount) return res.status(404).json({ error: 'not_found' });

    // Revoke existing sessions so user logs in fresh with the new password
    await pool.query('DELETE FROM app_sessions WHERE user_id = $1', [req.params.id]);
    await writeAudit(pool, { actorUserId: req.user!.id, action: 'operator.password_reset', entityType: 'user', entityId: req.params.id });
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

router.patch('/admin/operators/:id/toggle', requireAuth, requireRole('owner'), async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    if (req.params.id === req.user!.id) {
      return res.status(409).json({ error: 'cannot_disable_self', message: 'You cannot disable your own account.' });
    }
    const { rows } = await pool.query<{ id: string; email: string; is_enabled: boolean }>(
      `UPDATE users
       SET is_enabled = NOT is_enabled,
           online = CASE WHEN is_enabled THEN false ELSE online END
       WHERE id = $1
       RETURNING id, email, is_enabled`,
      [req.params.id],
    );
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    const nowEnabled = rows[0].is_enabled;
    if (!nowEnabled) {
      await pool.query('DELETE FROM app_sessions WHERE user_id = $1', [req.params.id]);
    }
    await writeAudit(pool, {
      actorUserId: req.user!.id,
      action: nowEnabled ? 'operator.enabled' : 'operator.disabled',
      entityType: 'user',
      entityId: req.params.id,
      meta: { email: rows[0].email },
    });
    return res.json({ id: rows[0].id, isEnabled: nowEnabled });
  } catch (err) {
    return next(err);
  }
});

router.delete('/admin/operators/:id', requireAuth, requireRole('owner'), async (req, res, next) => {
  try {
    if (!uuidSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'invalid_id' });
    if (req.params.id === req.user!.id) {
      return res.status(409).json({ error: 'cannot_delete_self', message: 'You cannot delete your own account.' });
    }
    const target = await pool.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [req.params.id]);
    if (!target.rowCount) return res.status(404).json({ error: 'not_found' });

    await waAdapter.disconnect(req.params.id).catch(() => {});
    await pool.query('DELETE FROM users WHERE id = $1', [req.params.id]);
    await writeAudit(pool, {
      actorUserId: req.user!.id,
      action: 'operator.deleted',
      entityType: 'user',
      entityId: req.params.id,
      meta: { email: target.rows[0].email },
    });
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

router.get('/admin/audit', requireAuth, requireRole('owner'), async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT a.id, a.action, a.entity_type AS "entityType", a.entity_id AS "entityId",
              a.status, a.severity, a.created_at AS "createdAt", u.display_name AS "actorName"
       FROM audit_events a LEFT JOIN users u ON u.id = a.actor_user_id
       ORDER BY a.created_at DESC LIMIT 100`,
    );
    return res.json({ events: rows });
  } catch (err) {
    return next(err);
  }
});
