# Bulk Sender Software (Unified React PWA)

Built per **`BRD-Follow-v1.0.docx` (`BRD-BSW-001`)** and **`DFD-Follow-v1.0.docx` (`DFD-BSW-002`)**.
Legacy dual-app/dual-DB/Electron/Tauri files are preserved under `legacy/`.

## Quick Start
```bash
cp .env.example .env
npm install
npm run db:migrate
npm run db:seed
```
Run API + Socket.IO (`:3003`) and PWA (`:5176`):
```bash
npm run dev:api
npm run dev
```
Production build:
```bash
npm run build
npm run build:api
```

## Key Security & BRD Controls
- Merged Operator + Owner Admin UI in one case-safe React PWA (no Electron/Tauri bloat).
- Single PostgreSQL database replacing MongoDB + SQLite split-brain.
- HTTP-only SHA-256 session cookie shared across HTTP **and** Socket.IO (zero `localStorage` JWT).
- Unified CORS allowlist shared by Express and Socket.IO.
- Mounted `/api/campaigns` (legacy `/api/whatsapp` alias removed).
- Auth-gated protected media (`GET /api/media/:key`, magic-byte check, 2 MB cap, UUID key, `nosniff`).
- Crash-safe `FOR UPDATE SKIP LOCKED` queue worker, lease recovery, global opt-out suppression & failed-only rerun.
- Isolated `WhatsAppAdapter` interface ready for Official WhatsApp Business Cloud API swap.
