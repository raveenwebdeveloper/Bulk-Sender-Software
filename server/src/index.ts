import http from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server as SocketServer } from 'socket.io';
import { allowedOrigins, config } from './config.js';
import { pool, writeAudit } from './db.js';
import { SESSION_COOKIE, parseCookieHeader, resolveSessionUser } from './auth.js';
import { router } from './routes.js';
import { setWaStatusEmitter } from './wa-adapter.js';
import { runRetentionCleanup, startCampaignWorker } from './worker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientDist = path.resolve(__dirname, '../../dist');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.NODE_ENV === 'production' ? 1 : false);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '30mb' }));
app.use(express.raw({ type: 'application/octet-stream', limit: '22mb' }));
app.use(cookieParser());

// Unified CORS allowlist shared by Express and Socket.IO (AC-08)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

app.use('/api', router);
app.use('/api', (_req, res) => res.status(404).json({ error: 'not_found' }));
if (config.NODE_ENV === 'production' && existsSync(path.join(clientDist, 'index.html'))) {
  const wellKnownDir = path.join(clientDist, '.well-known');
  if (existsSync(wellKnownDir)) {
    app.use('/.well-known', express.static(wellKnownDir));
  }
  app.use(express.static(clientDist));
  app.get('*', (_req, res) => res.sendFile(path.join(clientDist, 'index.html')));
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('Bulk Sender API error:', err);
  return res.status(500).json({ error: 'internal_server_error' });
});

const server = http.createServer(app);
const io = new SocketServer(server, {
  cors: {
    origin: allowedOrigins,
    credentials: true,
  },
});

setWaStatusEmitter((userId, state) => {
  io.to(userId).emit('wa:status', state);
});

// Socket.IO authenticated via HTTP-only session cookie (ZERO localStorage JWT!)
io.use(async (socket, next) => {
  try {
    const token = parseCookieHeader(socket.handshake.headers.cookie, SESSION_COOKIE);
    const user = await resolveSessionUser(token);
    if (!user) return next(new Error('unauthenticated'));
    socket.data.user = user;
    return next();
  } catch {
    return next(new Error('auth_error'));
  }
});

io.on('connection', async (socket) => {
  const user = socket.data.user as { id: string; role: string };
  socket.join(user.id);
  await pool.query('UPDATE users SET online = true, last_seen_at = NULL WHERE id = $1', [user.id]).catch(() => {});
  io.emit('presence:update', { userId: user.id, online: true });

  socket.on('disconnect', async () => {
    try {
      const remaining = await io.in(user.id).allSockets();
      if (remaining.size > 0) return;
      await pool.query('UPDATE users SET online = false, last_seen_at = now() WHERE id = $1', [user.id]);
      await writeAudit(pool, { actorUserId: user.id, action: 'presence.offline', entityType: 'user', entityId: user.id });
      io.emit('presence:update', { userId: user.id, online: false });
    } catch (err) {
      console.error('Presence disconnect error:', err);
    }
  });
});

// Reset stale presence on startup & start background jobs
pool.query('UPDATE users SET online = false').catch(() => {});
void runRetentionCleanup();
setInterval(() => void runRetentionCleanup(), 24 * 60 * 60 * 1000);
startCampaignWorker(io);

// Graceful shutdown so desktop app stops server cleanly
async function shutdown() {
  server.close();
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

server.listen(config.PORT, '0.0.0.0', () => {
  console.log(`Bulk Sender API + Socket.IO running on http://0.0.0.0:${config.PORT}`);
});
