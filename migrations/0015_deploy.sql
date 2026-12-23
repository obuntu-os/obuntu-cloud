-- Apps, databases and ready-made services on your own servers (src/deploy.ts).
-- A server runs obuntu-deployd, which only ever connects outwards: Cloud holds no SSH keys and opens no ports.
-- Variables, job details and webhook secrets are AES-GCM wrapped with MASTER_KEY.
CREATE TABLE deploy_servers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  join_hash TEXT,                       -- sha256 of the one-time install code
  join_expires INTEGER,
  token_hash TEXT,                      -- sha256 of the agent's token
  last_seen INTEGER,
  hot_until INTEGER NOT NULL DEFAULT 0, -- somebody is looking: the agent asks for work more often
  facts TEXT NOT NULL DEFAULT '{}',
  domain TEXT NOT NULL DEFAULT '',      -- apps get NAME.<domain> by default
  https INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX deploy_servers_tenant ON deploy_servers(tenant_id);
CREATE TABLE deploy_projects (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX deploy_projects_tenant ON deploy_projects(tenant_id);
CREATE TABLE deploy_envs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES deploy_projects(id),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (project_id, name)
);
CREATE TABLE deploy_resources (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES deploy_projects(id),
  env_id TEXT NOT NULL REFERENCES deploy_envs(id),
  server_id TEXT NOT NULL REFERENCES deploy_servers(id),
  kind TEXT NOT NULL CHECK (kind IN ('app','database','service')),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,                   -- the name other apps in the environment reach it by
  config TEXT NOT NULL,
  vars_enc TEXT NOT NULL,               -- {NAME: {v, secret}}
  hook_enc TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'new',    -- new | running | starting | stopped | failed | removing
  state_note TEXT NOT NULL DEFAULT '',
  stats TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deployed_at INTEGER,
  UNIQUE (env_id, slug)
);
CREATE INDEX deploy_resources_tenant ON deploy_resources(tenant_id, project_id);
CREATE INDEX deploy_resources_server ON deploy_resources(server_id);
CREATE TABLE deploy_domains (
  server_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  PRIMARY KEY (server_id, domain)
);
CREATE TABLE deploy_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- deploy | start | stop | restart | remove | logs | backup | restore
  state TEXT NOT NULL DEFAULT 'queued', -- queued | running | done | failed | cancelled
  actor TEXT NOT NULL,
  cause TEXT NOT NULL DEFAULT '',
  spec_enc TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  touched_at INTEGER
);
CREATE INDEX deploy_jobs_queue ON deploy_jobs(server_id, state, created_at);
CREATE INDEX deploy_jobs_resource ON deploy_jobs(resource_id, created_at);
CREATE TABLE deploy_logs (
  job_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  tenant_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  text TEXT NOT NULL,                   -- one or more lines
  PRIMARY KEY (job_id, seq)
);
CREATE INDEX deploy_logs_tenant ON deploy_logs(tenant_id);
