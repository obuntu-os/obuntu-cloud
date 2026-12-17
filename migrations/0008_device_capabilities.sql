-- Phase 2 device & action capabilities:
--   * TPM 2.0 hardware-backed device keys (`require_tpm` on join codes, `key_type` + `tpm_attestation` on devices)
--   * Directory + Cloud hybrid mode on one PC (`identity_mode` = 'local' | 'directory', `directory_realm`)
--   * Local-confirmation wipe lifecycle & action cancellation (`state`, `updated_at`, `cancel_delivered_at`)
ALTER TABLE join_codes ADD COLUMN require_tpm INTEGER NOT NULL DEFAULT 0 CHECK (require_tpm IN (0, 1));

ALTER TABLE devices ADD COLUMN key_type TEXT NOT NULL DEFAULT 'software' CHECK (key_type IN ('software', 'tpm2'));
ALTER TABLE devices ADD COLUMN tpm_attestation TEXT;
ALTER TABLE devices ADD COLUMN identity_mode TEXT NOT NULL DEFAULT 'local' CHECK (identity_mode IN ('local', 'directory'));
ALTER TABLE devices ADD COLUMN directory_realm TEXT;

ALTER TABLE device_actions ADD COLUMN state TEXT NOT NULL DEFAULT 'queued'
  CHECK (state IN ('queued', 'delivered', 'approved_locally', 'declined_locally', 'completed', 'cancelled'));
ALTER TABLE device_actions ADD COLUMN updated_at INTEGER;
ALTER TABLE device_actions ADD COLUMN cancel_delivered_at INTEGER;
