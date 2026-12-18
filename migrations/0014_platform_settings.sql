-- Encrypted platform-level configuration (billing provider keys, free tier allowance).
-- Values are AES-256-GCM wrapped with MASTER_KEY; raw secrets are never returned to the browser.
CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value_enc TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
