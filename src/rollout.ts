// Health-gated automatic ring promotion: evaluates canary ring check-ins (`policy_serial`,
// `ce_status`, `policy_stale`, freshness) before unlocking a policy serial for later update rings,
// and supports operator `pause`, `resume`, and `promote_now` overrides.
import { tenantDb } from "./tenancy.ts";
import { HttpError, type Ctx, type D1Like } from "./types.ts";
import { audit, iso, parseJsonCol, targeted } from "./util.ts";
import type { Tenant } from "./policy.ts";

const HOUR = 3_600_000;

export type RolloutState = "auto" | "paused" | "promoted";

export interface RingGate {
  enabled: boolean;
  min_pass_ratio: number;
  min_soaked: number;
  max_stale_hours: number;
  require_canary: boolean;
}

export const DEFAULT_GATE: RingGate = {
  enabled: false,
  min_pass_ratio: 0.9,
  min_soaked: 1,
  max_stale_hours: 48,
  require_canary: false,
};

export function parseRingGate(raw: unknown): RingGate {
  const g = parseJsonCol<Partial<RingGate>>(raw, {});
  return {
    enabled: g.enabled === true,
    min_pass_ratio: typeof g.min_pass_ratio === "number" ? g.min_pass_ratio : DEFAULT_GATE.min_pass_ratio,
    min_soaked: Number.isInteger(g.min_soaked) ? (g.min_soaked as number) : DEFAULT_GATE.min_soaked,
    max_stale_hours: Number.isInteger(g.max_stale_hours) ? (g.max_stale_hours as number) : DEFAULT_GATE.max_stale_hours,
    require_canary: g.require_canary === true,
  };
}

export function validateRingGate(input: unknown, base: RingGate = DEFAULT_GATE): RingGate {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new HttpError(400, "bad_field", "gate must be an object");
  const g = input as Record<string, unknown>;
  const enabled = g.enabled === undefined ? base.enabled : Boolean(g.enabled);
  const ratio = g.min_pass_ratio === undefined ? base.min_pass_ratio : Number(g.min_pass_ratio);
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1)
    throw new HttpError(400, "bad_field", "gate.min_pass_ratio must be between 0 and 1");
  const minSoaked = g.min_soaked === undefined ? base.min_soaked : Number(g.min_soaked);
  if (!Number.isInteger(minSoaked) || minSoaked < 1 || minSoaked > 10000)
    throw new HttpError(400, "bad_field", "gate.min_soaked must be an integer 1-10000");
  const maxStale = g.max_stale_hours === undefined ? base.max_stale_hours : Number(g.max_stale_hours);
  if (!Number.isInteger(maxStale) || maxStale < 1 || maxStale > 720)
    throw new HttpError(400, "bad_field", "gate.max_stale_hours must be 1-720");
  const requireCanary = g.require_canary === undefined ? base.require_canary : Boolean(g.require_canary);
  return { enabled, min_pass_ratio: ratio, min_soaked: minSoaked, max_stale_hours: maxStale, require_canary: requireCanary };
}

interface FleetDevice {
  hostname: string;
  ring: string;
  groups: string;
  last_seen: number | null;
  last_checkin: string | null;
}

interface CheckinSummary {
  policy_serial?: number | null;
  policy_stale?: boolean | null;
  ce_status?: string | null;
}

export interface RingRolloutEntry {
  ring: string;
  delay_hours: number;
  reaches_at: string;
  targeted_devices: number;
  on_serial: number;
  healthy: number;
  failing: number;
  stale: number;
  unlocked: boolean;
  status: "active" | "waiting_delay" | "waiting_canary" | "waiting_soak" | "held_unhealthy" | "paused" | "promoted";
}

export function evaluateRings(
  now: number,
  rings: Record<string, number>,
  gate: RingGate,
  policy: { serial: number; targets: string[]; created_at: number; rollout_state: RolloutState },
  fleet: FleetDevice[],
): RingRolloutEntry[] {
  const sorted = Object.entries(rings).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  const minDelay = sorted.length ? sorted[0][1] : 0;
  const freshCutoff = now - gate.max_stale_hours * HOUR;

  const parsed = fleet
    .map((d) => ({
      ring: d.ring,
      delay: rings[d.ring] ?? 0,
      groups: parseJsonCol<string[]>(d.groups, []),
      hostname: d.hostname,
      fresh: d.last_seen != null && Number(d.last_seen) >= freshCutoff,
      ck: parseJsonCol<CheckinSummary>(d.last_checkin, {}),
    }))
    .filter((d) => targeted(policy.targets, d.hostname, d.groups));

  return sorted.map(([ring, hours]) => {
    const inRing = parsed.filter((d) => d.ring === ring);
    const onSerial = inRing.filter((d) => (d.ck.policy_serial ?? 0) >= policy.serial);
    const healthy = onSerial.filter((d) => d.fresh && d.ck.ce_status === "PASS" && d.ck.policy_stale !== true).length;
    const failing = onSerial.filter((d) => d.ck.ce_status === "FAIL" || d.ck.policy_stale === true).length;
    const stale = inRing.filter((d) => !d.fresh).length;
    const reachesAt = iso(policy.created_at + hours * HOUR);

    if (policy.rollout_state === "paused") {
      return { ring, delay_hours: hours, reaches_at: reachesAt, targeted_devices: inRing.length, on_serial: onSerial.length, healthy, failing, stale, unlocked: false, status: "paused" };
    }
    if (policy.rollout_state === "promoted") {
      return { ring, delay_hours: hours, reaches_at: reachesAt, targeted_devices: inRing.length, on_serial: onSerial.length, healthy, failing, stale, unlocked: true, status: "promoted" };
    }
    if (policy.created_at + hours * HOUR > now) {
      return { ring, delay_hours: hours, reaches_at: reachesAt, targeted_devices: inRing.length, on_serial: onSerial.length, healthy, failing, stale, unlocked: false, status: "waiting_delay" };
    }
    if (!gate.enabled || hours <= minDelay) {
      return { ring, delay_hours: hours, reaches_at: reachesAt, targeted_devices: inRing.length, on_serial: onSerial.length, healthy, failing, stale, unlocked: true, status: "active" };
    }

    // Health gate: inspect all active targeted devices in earlier rings (`delay < hours`)
    const earlier = parsed.filter((d) => d.delay < hours);
    if (!earlier.length) {
      if (gate.require_canary) {
        return { ring, delay_hours: hours, reaches_at: reachesAt, targeted_devices: inRing.length, on_serial: onSerial.length, healthy, failing, stale, unlocked: false, status: "waiting_canary" };
      }
      return { ring, delay_hours: hours, reaches_at: reachesAt, targeted_devices: inRing.length, on_serial: onSerial.length, healthy, failing, stale, unlocked: true, status: "active" };
    }

    const earlierApplied = earlier.filter((d) => (d.ck.policy_serial ?? 0) >= policy.serial);
    const earlierFailing = earlierApplied.filter((d) => d.ck.ce_status === "FAIL" || d.ck.policy_stale === true);
    const earlierHealthy = earlierApplied.filter((d) => d.fresh && d.ck.ce_status === "PASS" && d.ck.policy_stale !== true);

    // Regression brake: if any applied canary device failed checks before enough devices soaked, or pass ratio is below threshold
    const needSoaked = Math.min(gate.min_soaked, earlier.length);
    if (earlierFailing.length > 0 && (earlierApplied.length === 0 || earlierHealthy.length / earlierApplied.length < gate.min_pass_ratio)) {
      return { ring, delay_hours: hours, reaches_at: reachesAt, targeted_devices: inRing.length, on_serial: onSerial.length, healthy, failing, stale, unlocked: false, status: "held_unhealthy" };
    }
    if (earlierApplied.length < needSoaked) {
      return { ring, delay_hours: hours, reaches_at: reachesAt, targeted_devices: inRing.length, on_serial: onSerial.length, healthy, failing, stale, unlocked: false, status: "waiting_soak" };
    }
    const ratio = earlierHealthy.length / earlierApplied.length;
    if (ratio < gate.min_pass_ratio) {
      return { ring, delay_hours: hours, reaches_at: reachesAt, targeted_devices: inRing.length, on_serial: onSerial.length, healthy, failing, stale, unlocked: false, status: "held_unhealthy" };
    }
    return { ring, delay_hours: hours, reaches_at: reachesAt, targeted_devices: inRing.length, on_serial: onSerial.length, healthy, failing, stale, unlocked: true, status: "active" };
  });
}

export async function loadActiveFleet(db: D1Like, tenantId: string): Promise<FleetDevice[]> {
  const { results } = await db.prepare(
    "SELECT hostname, ring, groups, last_seen, last_checkin FROM devices WHERE tenant_id=? AND status='active' LIMIT 5000",
  ).bind(tenantId).all<FleetDevice>();
  return results;
}

export async function policyRolloutReport(ctx: Ctx, t: Tenant & { ring_gate?: string }, serial: number) {
  const db = await tenantDb(ctx, t);
  const p = await db.prepare(
    "SELECT serial, targets, created_at, expires_at, rollout_state FROM policies WHERE tenant_id=? AND serial=?",
  ).bind(t.id, serial).first<{ serial: number; targets: string; created_at: number; expires_at: number; rollout_state: RolloutState }>();
  if (!p) throw new HttpError(404, "no_policy");
  const rings = parseJsonCol<Record<string, number>>(t.rings, { standard: 0 });
  const gate = parseRingGate(t.ring_gate);
  const targets = parseJsonCol<string[]>(p.targets, []);
  const fleet = await loadActiveFleet(db, t.id);
  const entries = evaluateRings(ctx.now, rings, gate, {
    serial: p.serial,
    targets,
    created_at: Number(p.created_at),
    rollout_state: (p.rollout_state ?? "auto") as RolloutState,
  }, fleet);
  return {
    serial: p.serial,
    rollout_state: (p.rollout_state ?? "auto") as RolloutState,
    created_at: iso(Number(p.created_at)),
    expires: iso(Number(p.expires_at)),
    targets,
    gate,
    rings: entries,
  };
}

export async function setPolicyRolloutState(
  ctx: Ctx,
  t: Tenant & { ring_gate?: string },
  serial: number,
  action: unknown,
  actorLabel: string,
) {
  const map: Record<string, RolloutState> = { pause: "paused", resume: "auto", promote_now: "promoted" };
  if (typeof action !== "string" || !(action in map))
    throw new HttpError(400, "bad_field", "action must be pause, resume, or promote_now");
  const next = map[action];
  const db = await tenantDb(ctx, t);
  const r = await db.prepare("UPDATE policies SET rollout_state=? WHERE tenant_id=? AND serial=?").bind(next, t.id, serial).run();
  if (!r.meta.changes) throw new HttpError(404, "no_policy");
  await audit(ctx, t.id, actorLabel, `policy.rollout.${action}`, `serial ${serial}`, db);
  return policyRolloutReport(ctx, t, serial);
}

/** Cron: emit an audit / SIEM alert once when a health-gated policy rollout is held due to canary failures. */
export async function checkHeldRollouts(ctx: Ctx): Promise<number> {
  const { results: tenants } = await ctx.env.DB.prepare("SELECT * FROM tenants").all<Tenant & { ring_gate?: string }>();
  let alerts = 0;
  for (const t of tenants) {
    const gate = parseRingGate(t.ring_gate);
    if (!gate.enabled) continue;
    const db = await tenantDb(ctx, t);
    const p = await db.prepare(
      "SELECT serial, targets, created_at, expires_at, rollout_state FROM policies WHERE tenant_id=? AND expires_at>? ORDER BY serial DESC LIMIT 1",
    ).bind(t.id, ctx.now).first<{ serial: number; targets: string; created_at: number; expires_at: number; rollout_state: RolloutState }>();
    if (!p || p.rollout_state !== "auto") continue;
    const rings = parseJsonCol<Record<string, number>>(t.rings, { standard: 0 });
    const fleet = await loadActiveFleet(db, t.id);
    const entries = evaluateRings(ctx.now, rings, gate, {
      serial: p.serial,
      targets: parseJsonCol<string[]>(p.targets, []),
      created_at: Number(p.created_at),
      rollout_state: "auto",
    }, fleet);
    const held = entries.filter((e) => e.status === "held_unhealthy").map((e) => e.ring);
    if (!held.length) continue;
    const detail = `serial ${p.serial} held before ${held.join(", ")}`;
    const already = await db.prepare("SELECT 1 AS ok FROM audit WHERE tenant_id=? AND action='policy.rollout.held' AND detail=? LIMIT 1")
      .bind(t.id, detail).first<{ ok: number }>();
    if (!already) {
      await audit(ctx, t.id, "system:rollout", "policy.rollout.held", detail, db);
      alerts++;
    }
  }
  return alerts;
}
