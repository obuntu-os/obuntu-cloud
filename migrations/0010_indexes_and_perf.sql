-- Hot-path composite & partial indexes for multi-thousand-device fleets and scheduled state GC.
CREATE INDEX IF NOT EXISTS devices_tenant_host ON devices(tenant_id, hostname);
CREATE INDEX IF NOT EXISTS devices_tenant_ring ON devices(tenant_id, status, ring);

-- Every device checks for pending/cancelled actions hourly; partial index keeps it O(1) even as history grows.
CREATE INDEX IF NOT EXISTS device_actions_pending ON device_actions(device_id, tenant_id, state, requested_at);
CREATE INDEX IF NOT EXISTS device_actions_tenant ON device_actions(tenant_id, requested_at DESC);

-- Indexes supporting O(log N) scheduled garbage collection of transient state.
CREATE INDEX IF NOT EXISTS join_codes_expiry ON join_codes(expires_at);
CREATE INDEX IF NOT EXISTS nonces_ts ON nonces(ts);
CREATE INDEX IF NOT EXISTS rate_limits_at ON rate_limits(at);
