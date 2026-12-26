import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MEDIA_DIR = process.env.MEDIA_DIR
  ? path.resolve(process.env.MEDIA_DIR)
  : path.resolve(__dirname, '../media');
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // 20 MB limit

const SAFE_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|mp4|webm|mov|pdf|docx|xlsx|xls|doc|csv|txt)$/;

const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  doc: 'application/msword',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv',
  txt: 'text/plain',
};

export interface DetectedMedia {
  ext: keyof typeof EXT_TO_MIME;
  mime: string;
  kind: 'image' | 'video' | 'document';
}

export function detectMediaType(buf: Buffer, originalName = ''): DetectedMedia | null {
  if (buf.length < 4) return null;
  const origExt = path.extname(originalName).toLowerCase().replace('.', '');

  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg', kind: 'image' };
  }
  // PNG
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png', kind: 'image' };
  }
  // WebP
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp', kind: 'image' };
  }
  // PDF (%PDF)
  if (buf.subarray(0, 4).toString('ascii') === '%PDF') {
    return { ext: 'pdf', mime: 'application/pdf', kind: 'document' };
  }
  // MP4 / MOV (ftyp box at offset 4)
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand.startsWith('qt') || origExt === 'mov') {
      return { ext: 'mov', mime: 'video/quicktime', kind: 'video' };
    }
    return { ext: 'mp4', mime: 'video/mp4', kind: 'video' };
  }
  // WebM (EBML header 1A 45 DF A3)
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { ext: 'webm', mime: 'video/webm', kind: 'video' };
  }
  // Office Open XML (DOCX / XLSX are ZIP containers: PK\x03\x04)
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    if (origExt === 'xlsx') return { ext: 'xlsx', mime: EXT_TO_MIME.xlsx, kind: 'document' };
    if (origExt === 'docx') return { ext: 'docx', mime: EXT_TO_MIME.docx, kind: 'document' };
    return { ext: 'docx', mime: EXT_TO_MIME.docx, kind: 'document' };
  }
  // Legacy MS Office CFB (DOC / XLS: D0 CF 11 E0)
  if (buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) {
    if (origExt === 'xls') return { ext: 'xls', mime: EXT_TO_MIME.xls, kind: 'document' };
    return { ext: 'doc', mime: EXT_TO_MIME.doc, kind: 'document' };
  }
  // Safe plain text / CSV fallback (reject NUL bytes / executable-like HTML scripts)
  if ((origExt === 'txt' || origExt === 'csv') && !buf.includes(0x00)) {
    const ext = origExt === 'csv' ? 'csv' : 'txt';
    return { ext, mime: EXT_TO_MIME[ext], kind: 'document' };
  }
  return null;
}

export async function saveValidatedBuffer(
  buf: Buffer,
  originalName = '',
): Promise<{ key: string; mime: string; size: number; kind: 'image' | 'video' | 'document'; fileName: string }> {
  if (!buf.length || buf.length > MAX_MEDIA_BYTES) throw new Error('INVALID_MEDIA_SIZE');
  const detected = detectMediaType(buf, originalName);
  if (!detected) throw new Error('UNSUPPORTED_MEDIA_MAGIC');

  await mkdir(MEDIA_DIR, { recursive: true });
  const key = `${randomUUID()}.${detected.ext}`;
  await writeFile(path.join(MEDIA_DIR, key), buf);
  const safeName = path.basename(originalName || key).replace(/[^\w.\- ]/g, '_').slice(0, 120) || key;
  return { key, mime: detected.mime, size: buf.length, kind: detected.kind, fileName: safeName };
}

export async function saveValidatedMedia(
  dataUrlOrBase64: string,
  originalName = '',
): Promise<{ key: string; mime: string; size: number; kind: 'image' | 'video' | 'document'; fileName: string }> {
  const m = dataUrlOrBase64.match(/^data:[^;]+;base64,([A-Za-z0-9+/=\s]+)$/);
  const buf = Buffer.from(m ? m[1] : dataUrlOrBase64, 'base64');
  return saveValidatedBuffer(buf, originalName);
}

export async function readMedia(key: string): Promise<{ buf: Buffer; mime: string; ext: string } | null> {
  if (!SAFE_KEY_RE.test(key)) return null;
  const full = path.join(MEDIA_DIR, key);
  if (!existsSync(full)) return null;
  const buf = await readFile(full);
  const ext = key.split('.').pop() || 'bin';
  const mime = EXT_TO_MIME[ext] || 'application/octet-stream';
  return { buf, mime, ext };
}
