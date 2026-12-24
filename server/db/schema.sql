-- BRD-BSW-001 / DFD-BSW-002: Unified Bulk Sender Platform Schema
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Single-source users & real-time presence (replaces MongoDB + SQLite split-brain)
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'operator')),
  daily_limit integer NOT NULL DEFAULT 500 CHECK (daily_limit > 0),
  online boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz,
  is_enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bsw_sessions_user ON app_sessions(user_id);

CREATE TABLE IF NOT EXISTS contact_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES contact_groups(id) ON DELETE CASCADE,
  phone_e164 text NOT NULL,
  name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (group_id, phone_e164)
);
CREATE INDEX IF NOT EXISTS idx_bsw_contacts_group ON contacts(group_id);

CREATE TABLE IF NOT EXISTS opt_out_suppression (
  phone_e164 text PRIMARY KEY,
  reason text NOT NULL DEFAULT 'user_opt_out',
  added_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS media_assets (
  media_key text PRIMARY KEY,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mime_type text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wa_sessions (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  adapter_mode text NOT NULL DEFAULT 'mock',
  status text NOT NULL CHECK (status IN ('disconnected', 'qr_ready', 'connected')) DEFAULT 'disconnected',
  qr_code text,
  phone_label text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id uuid REFERENCES contact_groups(id) ON DELETE SET NULL,
  name text NOT NULL,
  message_template text NOT NULL,
  attachment_key text REFERENCES media_assets(media_key) ON DELETE SET NULL,
  status text NOT NULL CHECK (status IN ('draft', 'running', 'paused', 'stopped', 'completed')) DEFAULT 'draft',
  max_per_minute integer NOT NULL DEFAULT 20 CHECK (max_per_minute BETWEEN 1 AND 120),
  max_retries integer NOT NULL DEFAULT 3 CHECK (max_retries BETWEEN 0 AND 10),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bsw_campaigns_owner ON campaigns(owner_user_id, created_at DESC);

-- Crash-safe persistent queue (FOR UPDATE SKIP LOCKED)
CREATE TABLE IF NOT EXISTS campaign_messages (
  id bigserial PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  phone_e164 text NOT NULL,
  recipient_name text NOT NULL DEFAULT '',
  rendered_text text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'skipped')) DEFAULT 'queued',
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  lease_until timestamptz,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, phone_e164)
);
CREATE INDEX IF NOT EXISTS idx_bsw_cm_queue ON campaign_messages(status, lease_until, id);
CREATE INDEX IF NOT EXISTS idx_bsw_cm_campaign ON campaign_messages(campaign_id, status);

CREATE TABLE IF NOT EXISTS audit_events (
  id bigserial PRIMARY KEY,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  status text NOT NULL DEFAULT 'ok',
  severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'error')),
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bsw_audit_created ON audit_events(created_at DESC);
