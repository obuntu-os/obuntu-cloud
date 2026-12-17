-- SCIM 2.0 group and console-administrator provisioning:
--   * `scim_tokens`: per-tenant SHA-256 hashed bearer tokens (control plane)
--   * `scim_users`, `scim_groups`, `scim_group_members`: SCIM 2.0 directory sync state;
--     console admin seats in `admins` are reconciled automatically from role-mapped SCIM groups,
--     and policy target groups are exposed to the console even before computers in that group enrol.
ALTER TABLE admins ADD COLUMN scim_user_id TEXT;

CREATE TABLE scim_tokens (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  label TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  issuer TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX scim_tokens_tenant ON scim_tokens(tenant_id);

CREATE TABLE scim_users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  external_id TEXT,
  user_name TEXT NOT NULL,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, user_name)
);

CREATE TABLE scim_groups (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  external_id TEXT,
  display_name TEXT NOT NULL,
  slug TEXT NOT NULL,
  mapped_role TEXT CHECK (mapped_role IS NULL OR mapped_role IN ('owner', 'admin', 'helpdesk', 'auditor')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, display_name)
);

CREATE TABLE scim_group_members (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  group_id TEXT NOT NULL REFERENCES scim_groups(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES scim_users(id) ON DELETE CASCADE,
  PRIMARY KEY (tenant_id, group_id, user_id)
);
