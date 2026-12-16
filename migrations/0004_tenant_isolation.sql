-- Per-tenant D1 database isolation (`db_binding`) and data-residency / jurisdiction options.
-- Control-plane `device_routes` maps device_id -> tenant_id so device requests route straight to
-- the tenant's dedicated D1 database without scanning across databases.
ALTER TABLE tenants ADD COLUMN jurisdiction TEXT NOT NULL DEFAULT 'global'
  CHECK (jurisdiction IN ('global','eu','uk','us','fedramp'));
ALTER TABLE tenants ADD COLUMN db_binding TEXT;

CREATE TABLE device_routes (
  device_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id)
);
CREATE INDEX device_routes_tenant ON device_routes(tenant_id);
INSERT OR IGNORE INTO device_routes (device_id, tenant_id) SELECT id, tenant_id FROM devices;
