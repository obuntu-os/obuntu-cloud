// Platform Super-Admin API: gated strictly by PLATFORM_ADMIN_EMAILS (never hardcoded).
// Lets the platform operator inspect all companies, active devices, monthly server usage,
// and override plans, seat limits, or suspension state across tenants.
import { actorFromRequest } from "./oidc.ts";
import { currentMonth, FREE_DEVICE_ALLOWANCE, PLANS, type PlanSpec } from "./accounts.ts";
import { HttpError, type Actor, type Ctx, type Env } from "./types.ts";
import { audit, iso, json, readJson } from "./util.ts";

export function isPlatformAdmin(env: Env, actor: Actor | null | undefined): boolean {
  if (!actor?.email || !env.PLATFORM_ADMIN_EMAILS) return false;
  const allow = env.PLATFORM_ADMIN_EMAILS.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return allow.includes(actor.email.toLowerCase());
}

async function requirePlatformAdmin(ctx: Ctx, req: Request): Promise<Actor> {
  const actor = await actorFromRequest(req, ctx);
  if (!isPlatformAdmin(ctx.env, actor)) throw new HttpError(403, "platform_admin_only", "Platform operator access required.");
  return actor;
}

export async function listPlatformTenants(ctx: Ctx, req: Request): Promise<Response> {
  await requirePlatformAdmin(ctx, req);
  const month = currentMonth(ctx.now);
  const { results: tenants } = await ctx.env.DB.prepare(
    "SELECT id, name, plan, seat_limit, billing_email, jurisdiction, created_at, suspended_at FROM tenants ORDER BY created_at DESC LIMIT 500",
  ).all<{ id: string; name: string; plan: string; seat_limit: number | null; billing_email: string | null; jurisdiction: string; created_at: number; suspended_at: number | null }>();

  const out = [];
  for (const t of tenants) {
    const devRow = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE tenant_id=? AND status='active'").bind(t.id).first<{ n: number }>();
    const admRow = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM admins WHERE tenant_id=?").bind(t.id).first<{ n: number }>();
    const usgRow = await ctx.env.DB.prepare("SELECT checkins, webhook_deliveries, archive_bytes FROM tenant_usage WHERE tenant_id=? AND month=?").bind(t.id, month).first<{ checkins: number; webhook_deliveries: number; archive_bytes: number }>();
    const active = devRow?.n ?? 0;
    out.push({
      id: t.id, name: t.name, plan: t.plan, seat_limit: t.seat_limit,
      billing_email: t.billing_email, jurisdiction: t.jurisdiction,
      created_at: iso(t.created_at), suspended: Boolean(t.suspended_at),
      admins: admRow?.n ?? 0, active_devices: active,
      billable_devices: Math.max(0, active - FREE_DEVICE_ALLOWANCE),
      usage: { month, checkins: usgRow?.checkins ?? 0, webhook_deliveries: usgRow?.webhook_deliveries ?? 0, archive_bytes: usgRow?.archive_bytes ?? 0 },
    });
  }
  return json({ month, free_devices: FREE_DEVICE_ALLOWANCE, tenants: out });
}

export async function patchPlatformTenant(ctx: Ctx, req: Request, tenantId: string): Promise<Response> {
  const actor = await requirePlatformAdmin(ctx, req);
  const b = await readJson(req, 4 * 1024);
  const cur = await ctx.env.DB.prepare("SELECT id, plan, seat_limit, suspended_at FROM tenants WHERE id=?").bind(tenantId).first<{ id: string; plan: string; seat_limit: number | null; suspended_at: number | null }>();
  if (!cur) throw new HttpError(404, "no_tenant");

  const nextPlan = b.plan !== undefined ? String(b.plan) as PlanSpec["id"] : cur.plan as PlanSpec["id"];
  if (!(nextPlan in PLANS)) throw new HttpError(400, "bad_field", "invalid plan");
  const nextLimit = b.seat_limit !== undefined ? (b.seat_limit === null ? null : Number(b.seat_limit)) : (b.plan !== undefined ? PLANS[nextPlan].seat_limit : cur.seat_limit);
  if (nextLimit !== null && (!Number.isInteger(nextLimit) || nextLimit < 0 || nextLimit > 1_000_000))
    throw new HttpError(400, "bad_field", "seat_limit must be null or 0..1000000");
  const nextSuspended = b.suspended !== undefined ? (b.suspended ? ctx.now : null) : cur.suspended_at;

  await ctx.env.DB.prepare("UPDATE tenants SET plan=?, seat_limit=?, suspended_at=? WHERE id=?")
    .bind(nextPlan, nextLimit, nextSuspended, tenantId).run();
  await audit(ctx, tenantId, `platform:${actor.email}`, "platform.tenant.update", `plan=${nextPlan} limit=${nextLimit ?? "unlimited"} suspended=${Boolean(nextSuspended)}`);
  return json({ ok: true, id: tenantId, plan: nextPlan, seat_limit: nextLimit, suspended: Boolean(nextSuspended) });
}
