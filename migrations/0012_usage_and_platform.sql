-- Monthly per-tenant server usage metering for usage-based billing (first 5 devices free).

CREATE TABLE IF NOT EXISTS tenant_usage (
  tenant_id           TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  month               TEXT NOT NULL,            -- YYYY-MM
  checkins            INTEGER NOT NULL DEFAULT 0,
  webhook_deliveries  INTEGER NOT NULL DEFAULT 0,
  archive_bytes       INTEGER NOT NULL DEFAULT 0,
  updated_at          INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, month)
);

ALTER TABLE tenants ADD COLUMN stripe_customer_id TEXT;
ALTER TABLE tenants ADD COLUMN stripe_subscription_id TEXT;
ALTER TABLE tenants ADD COLUMN suspended_at INTEGER;
