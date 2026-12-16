-- Signed compliance evidence archives: metadata lives in the tenant's D1 / SQLite DB; report bytes
-- live in Cloudflare R2 (`EVIDENCE_BUCKET`) when bound, or inline in `body` on self-hosted / Free tier.
CREATE TABLE evidence_archives (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  retention_days INTEGER NOT NULL,
  retain_until INTEGER NOT NULL,
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  storage TEXT NOT NULL CHECK (storage IN ('r2', 'db')),
  r2_key TEXT,
  sha256 TEXT NOT NULL,
  signature TEXT,                       -- minisign signature over exact report JSON bytes
  summary TEXT NOT NULL DEFAULT '{}',
  body TEXT                             -- populated only when storage = 'db'
);
CREATE INDEX evidence_archives_tenant ON evidence_archives(tenant_id, created_at DESC);
CREATE INDEX evidence_archives_expiry ON evidence_archives(retain_until);
