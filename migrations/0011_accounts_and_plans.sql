-- Built-in accounts, one-time team invites, and optional SaaS plans (disabled in self-hosted mode).

CREATE TABLE IF NOT EXISTS accounts (
  id             TEXT PRIMARY KEY,
  email          TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL DEFAULT '',
  password_hash  TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  disabled_at    INTEGER
);
CREATE INDEX IF NOT EXISTS accounts_email ON accounts (email);

CREATE TABLE IF NOT EXISTS invites (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email        TEXT NOT NULL,
  role         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_by   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  accepted_at  INTEGER
);
CREATE INDEX IF NOT EXISTS invites_tenant ON invites (tenant_id, expires_at);

ALTER TABLE tenants ADD COLUMN plan TEXT NOT NULL DEFAULT 'free';
ALTER TABLE tenants ADD COLUMN seat_limit INTEGER;
ALTER TABLE tenants ADD COLUMN billing_email TEXT;
