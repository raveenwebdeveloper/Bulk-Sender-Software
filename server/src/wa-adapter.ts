import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type WASocket,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import { config } from './config.js';
import { pool } from './db.js';
import { readMedia } from './media.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WA_AUTH_ROOT = process.env.WA_AUTH_DIR
  ? path.resolve(process.env.WA_AUTH_DIR)
  : path.resolve(__dirname, '../wa-auth');

/**
 * Isolated WhatsApp Adapter Interface (BRD-BSW-001 SCP-06).
 * Decouples queue dispatch from provider internals so Baileys can be
 * swapped cleanly to the Official WhatsApp Business Cloud API.
 */
export interface SendMessagePayload {
  ownerUserId: string;
  toE164: string;
  text: string;
  attachmentKey?: string | null;
}

export interface SendMessageResult {
  ok: boolean;
  providerMessageId?: string;
  error?: string;
}

export interface WaSessionState {
  adapterMode: 'mock' | 'baileys' | 'cloud_api';
  status: 'disconnected' | 'qr_ready' | 'connected';
  qrCode: string | null;
  phoneLabel: string | null;
}

export interface WhatsAppAdapter {
  readonly mode: 'mock' | 'baileys' | 'cloud_api';
  requestPairing(ownerUserId: string): Promise<WaSessionState>;
  disconnect(ownerUserId: string): Promise<void>;
  getState(ownerUserId: string): Promise<WaSessionState>;
  send(payload: SendMessagePayload): Promise<SendMessageResult>;
}

type StatusEmitter = (userId: string, state: WaSessionState) => void;
let emitStatus: StatusEmitter | null = null;
export function setWaStatusEmitter(fn: StatusEmitter) {
  emitStatus = fn;
}

async function persistSession(userId: string, state: WaSessionState) {
  await pool.query(
    `INSERT INTO wa_sessions (user_id, adapter_mode, status, qr_code, phone_label, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (user_id) DO UPDATE SET
       adapter_mode = EXCLUDED.adapter_mode,
       status = EXCLUDED.status,
       qr_code = EXCLUDED.qr_code,
       phone_label = EXCLUDED.phone_label,
       updated_at = now()`,
    [userId, state.adapterMode, state.status, state.qrCode, state.phoneLabel],
  ).catch((err) => console.error('Could not persist WA session:', err));
  emitStatus?.(userId, state);
}

/* ==================== MOCK ADAPTER (safe dev fallback) ==================== */
class MockWhatsAppAdapter implements WhatsAppAdapter {
  readonly mode = 'mock' as const;

  async requestPairing(ownerUserId: string): Promise<WaSessionState> {
    const qrText = `MOCK-WA-QR:${ownerUserId.slice(0, 8)}:${Date.now()}`;
    const dataUrl = await QRCode.toDataURL(qrText, { width: 280, margin: 2 });
    const state: WaSessionState = {
      adapterMode: 'mock',
      status: 'connected',
      qrCode: dataUrl,
      phoneLabel: 'Simulated Sandbox Line',
    };
    await persistSession(ownerUserId, state);
    return state;
  }

  async disconnect(ownerUserId: string) {
    await persistSession(ownerUserId, { adapterMode: 'mock', status: 'disconnected', qrCode: null, phoneLabel: null });
  }

  async getState(ownerUserId: string): Promise<WaSessionState> {
    const { rows } = await pool.query<{ adapter_mode: 'mock'; status: WaSessionState['status']; qr_code: string | null; phone_label: string | null }>(
      'SELECT adapter_mode, status, qr_code, phone_label FROM wa_sessions WHERE user_id = $1',
      [ownerUserId],
    );
    return rows[0]
      ? { adapterMode: 'mock', status: rows[0].status, qrCode: rows[0].qr_code, phoneLabel: rows[0].phone_label }
      : { adapterMode: 'mock', status: 'disconnected', qrCode: null, phoneLabel: null };
  }

  async send(payload: SendMessagePayload): Promise<SendMessageResult> {
    if (payload.toE164.endsWith('0000')) return { ok: false, error: 'SIMULATED_TRANSIENT_FAILURE' };
    return { ok: true, providerMessageId: `mock_${Date.now()}_${payload.toE164.slice(-4)}` };
  }
}

/* ==================== REAL BAILEYS ADAPTER (QR Linking + Live Sending) ==================== */
class BaileysWhatsAppAdapter implements WhatsAppAdapter {
  readonly mode = 'baileys' as const;
  private sockets = new Map<string, WASocket>();
  private initializing = new Set<string>();
  private states = new Map<string, WaSessionState>();
  private manualLogout = new Set<string>();

  private authPath(userId: string) {
    // Sanitize userId (UUID) to prevent any path traversal
    const safe = userId.replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(WA_AUTH_ROOT, safe);
  }

  private async ensureSocket(userId: string): Promise<WaSessionState> {
    const existing = this.states.get(userId);
    if (this.sockets.has(userId) && existing && existing.status !== 'disconnected') {
      return existing;
    }
    if (this.initializing.has(userId)) {
      return existing ?? { adapterMode: 'baileys', status: 'disconnected', qrCode: null, phoneLabel: null };
    }

    this.initializing.add(userId);
    this.manualLogout.delete(userId);

    const dir = this.authPath(userId);
    fs.mkdirSync(dir, { recursive: true });

    try {
      const { state, saveCreds } = await useMultiFileAuthState(dir);
      let version: [number, number, number] | undefined;
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
      } catch {
        // Fallback to Baileys bundled version if offline/blocked
      }

      const logger = pino({ level: 'silent' });
      const sock = makeWASocket({
        auth: state,
        version,
        logger,
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: false,
      });

      this.sockets.set(userId, sock);
      const pendingState: WaSessionState = { adapterMode: 'baileys', status: 'disconnected', qrCode: null, phoneLabel: null };
      this.states.set(userId, pendingState);

      sock.ev.on('creds.update', () => {
        void saveCreds().catch((err) => console.error('WA saveCreds failed:', err));
      });

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            const qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
            const s: WaSessionState = { adapterMode: 'baileys', status: 'qr_ready', qrCode: qrDataUrl, phoneLabel: null };
            this.states.set(userId, s);
            await persistSession(userId, s);
          } catch (err) {
            console.error('QR render failed:', err);
          }
        }

        if (connection === 'open') {
          const jid = sock.user?.id || '';
          const phoneDigits = jid.split(':')[0]?.split('@')[0] || '';
          const label = phoneDigits ? `+${phoneDigits}` : 'WhatsApp Linked';
          const s: WaSessionState = { adapterMode: 'baileys', status: 'connected', qrCode: null, phoneLabel: label };
          this.states.set(userId, s);
          await persistSession(userId, s);
          console.log(`🟢 WhatsApp linked for user ${userId}: ${label}`);
        }

        if (connection === 'close') {
          this.sockets.delete(userId);
          const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
          const isLoggedOut = this.manualLogout.has(userId) || statusCode === DisconnectReason.loggedOut;

          if (isLoggedOut) {
            this.manualLogout.delete(userId);
            const s: WaSessionState = { adapterMode: 'baileys', status: 'disconnected', qrCode: null, phoneLabel: null };
            this.states.set(userId, s);
            await persistSession(userId, s);
            if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
            return;
          }

          // Reconnect automatically on transient network drop / restart
          console.log(`♻️ Reconnecting WhatsApp for ${userId} (code ${statusCode ?? 'unknown'})...`);
          setTimeout(() => {
            void this.ensureSocket(userId);
          }, 4000);
        }
      });

      return pendingState;
    } catch (err) {
      console.error('Baileys init failed:', err);
      this.sockets.delete(userId);
      const s: WaSessionState = { adapterMode: 'baileys', status: 'disconnected', qrCode: null, phoneLabel: null };
      this.states.set(userId, s);
      await persistSession(userId, s);
      return s;
    } finally {
      this.initializing.delete(userId);
    }
  }

  async requestPairing(ownerUserId: string): Promise<WaSessionState> {
    return this.ensureSocket(ownerUserId);
  }

  async getState(ownerUserId: string): Promise<WaSessionState> {
    const live = this.states.get(ownerUserId);
    if (live) return live;
    const { rows } = await pool.query<{ status: WaSessionState['status']; qr_code: string | null; phone_label: string | null }>(
      'SELECT status, qr_code, phone_label FROM wa_sessions WHERE user_id = $1',
      [ownerUserId],
    );
    // Reset stale DB 'connected' if process restarted without an active socket yet
    if (rows[0]?.status === 'connected' && !this.sockets.has(ownerUserId)) {
      return { adapterMode: 'baileys', status: 'disconnected', qrCode: null, phoneLabel: rows[0].phone_label };
    }
    return rows[0]
      ? { adapterMode: 'baileys', status: rows[0].status, qrCode: rows[0].qr_code, phoneLabel: rows[0].phone_label }
      : { adapterMode: 'baileys', status: 'disconnected', qrCode: null, phoneLabel: null };
  }

  async disconnect(ownerUserId: string) {
    this.manualLogout.add(ownerUserId);
    const sock = this.sockets.get(ownerUserId);
    if (sock) {
      try { await sock.logout(); } catch {}
      try { sock.end(undefined); } catch {}
      this.sockets.delete(ownerUserId);
    }
    const dir = this.authPath(ownerUserId);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    const s: WaSessionState = { adapterMode: 'baileys', status: 'disconnected', qrCode: null, phoneLabel: null };
    this.states.set(ownerUserId, s);
    await persistSession(ownerUserId, s);
  }

  async send(payload: SendMessagePayload): Promise<SendMessageResult> {
    const sock = this.sockets.get(payload.ownerUserId);
    const state = this.states.get(payload.ownerUserId);
    if (!sock || state?.status !== 'connected') {
      return { ok: false, error: 'WHATSAPP_NOT_CONNECTED' };
    }

    const digits = payload.toE164.replace(/\D/g, '');
    if (!digits) return { ok: false, error: 'INVALID_PHONE' };
    const jid = `${digits}@s.whatsapp.net`;

    try {
      let sent;
      if (payload.attachmentKey) {
        const media = await readMedia(payload.attachmentKey);
        if (media) {
          if (media.mime.startsWith('image/')) {
            sent = await sock.sendMessage(jid, {
              image: media.buf,
              mimetype: media.mime,
              caption: payload.text,
            });
          } else if (media.mime.startsWith('video/')) {
            sent = await sock.sendMessage(jid, {
              video: media.buf,
              mimetype: media.mime,
              caption: payload.text,
            });
          } else {
            sent = await sock.sendMessage(jid, {
              document: media.buf,
              mimetype: media.mime,
              fileName: `attachment.${media.ext}`,
              caption: payload.text,
            });
          }
        } else {
          sent = await sock.sendMessage(jid, { text: payload.text });
        }
      } else {
        sent = await sock.sendMessage(jid, { text: payload.text });
      }
      return { ok: true, providerMessageId: sent?.key?.id ?? undefined };
    } catch (err) {
      return { ok: false, error: (err as Error).message || 'BAILEYS_SEND_FAILED' };
    }
  }
}

export const waAdapter: WhatsAppAdapter =
  config.WA_ADAPTER_MODE === 'baileys'
    ? new BaileysWhatsAppAdapter()
    : new MockWhatsAppAdapter();
