-- Extra servers for a stateless app (one app running across several servers).
-- Each replica server receives the same deploy/start/stop/restart/remove jobs
-- and reports its own state and resource usage independently.
CREATE TABLE deploy_replicas (
  resource_id TEXT NOT NULL REFERENCES deploy_resources(id),
  server_id TEXT NOT NULL REFERENCES deploy_servers(id),
  tenant_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'new',
  state_note TEXT NOT NULL DEFAULT '',
  stats TEXT NOT NULL DEFAULT '{}',
  deployed_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (resource_id, server_id)
);
CREATE INDEX deploy_replicas_server ON deploy_replicas(server_id);
CREATE INDEX deploy_replicas_tenant ON deploy_replicas(tenant_id);
