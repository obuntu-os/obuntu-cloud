-- SIEM webhooks: per-tenant HTTPS endpoints with AES-GCM wrapped HMAC-SHA256 signing secrets.
CREATE TABLE webhooks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL,
  secret_wrapped TEXT NOT NULL,
  events TEXT NOT NULL DEFAULT '["*"]',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  last_delivery_at INTEGER,
  last_status INTEGER,
  failure_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX webhooks_tenant ON webhooks(tenant_id, enabled);
