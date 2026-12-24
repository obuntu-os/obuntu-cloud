-- Off-site backup storage (S3-compatible: R2, Backblaze B2, AWS S3, MinIO, etc.).
-- Credentials are AES-GCM wrapped with MASTER_KEY and never sent back to the browser.
CREATE TABLE deploy_backup_storage (
  tenant_id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL,
  bucket TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT 'auto',
  prefix TEXT NOT NULL DEFAULT '',
  creds_enc TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
