-- First-user Platform Super-Admin, Pure Post-Quantum (ML-DSA-65 / ML-KEM-768) keys,
-- GDPR consent-gated support access, and per-tenant quota limits.

ALTER TABLE accounts ADD COLUMN is_platform_admin INTEGER NOT NULL DEFAULT 0;

ALTER TABLE tenants ADD COLUMN pq_pub TEXT;
ALTER TABLE tenants ADD COLUMN pq_priv TEXT;
ALTER TABLE tenants ADD COLUMN support_grant_until INTEGER;
ALTER TABLE tenants ADD COLUMN support_grant_by TEXT;
ALTER TABLE tenants ADD COLUMN max_checkins_month INTEGER;
