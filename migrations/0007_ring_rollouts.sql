-- Health-gated automatic ring promotion: tenant-level canary health gate settings (`ring_gate`)
-- and per-policy rollout control state (`auto` | `paused` | `promoted`).
ALTER TABLE tenants ADD COLUMN ring_gate TEXT NOT NULL
  DEFAULT '{"enabled":false,"min_pass_ratio":0.9,"min_soaked":1,"max_stale_hours":48,"require_canary":false}';

ALTER TABLE policies ADD COLUMN rollout_state TEXT NOT NULL DEFAULT 'auto'
  CHECK (rollout_state IN ('auto', 'paused', 'promoted'));
