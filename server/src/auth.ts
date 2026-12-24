import { createHash, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { pool, writeAudit } from './db.js';

export type BswRole = 'owner' | 'operator';

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  role: BswRole;
  dailyLimit: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export const SESSION_COOKIE = 'bsw_session';
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const newOpaqueToken = () => randomBytes(32).toString('base64url');

export function parseCookieHeader(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return undefined;
}

export async function resolveSessionUser(token: string | undefined): Promise<AuthUser | null> {
  if (!token || token.length > 128) return null;
  const { rows } = await pool.query<{
    id: string; email: string; display_name: string; role: BswRole; daily_limit: number;
  }>(
    `SELECT u.id, u.email, u.display_name, u.role, u.daily_limit
     FROM app_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.is_enabled = true`,
    [hashToken(token)],
  );
  const r = rows[0];
  return r ? { id: r.id, email: r.email, displayName: r.display_name, role: r.role, dailyLimit: r.daily_limit } : null;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const token = req.cookies?.[SESSION_COOKIE] as string | undefined;
    const user = await resolveSessionUser(token);
    if (!user) return res.status(401).json({ error: 'unauthenticated' });
    req.user = user;
    return next();
  } catch (err) {
    return next(err);
  }
}

export function requireRole(...roles: BswRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'unauthenticated' });
    if (!roles.includes(req.user.role)) {
      void writeAudit(pool, {
        actorUserId: req.user.id,
        action: 'access.denied',
        entityType: 'route',
        entityId: req.originalUrl,
        status: 'denied',
        severity: 'warning',
      }).catch(() => {});
      return res.status(403).json({ error: 'forbidden' });
    }
    return next();
  };
}
