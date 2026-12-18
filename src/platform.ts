// Platform Super-Admin API: gated strictly by PLATFORM_ADMIN_EMAILS (never hardcoded).
// Lets the platform operator inspect all companies, active devices, monthly server usage,
// and override plans, seat limits, or suspension state across tenants.
import { actorFromRequest } from "./oidc.ts";
import { currentMonth, FREE_DEVICE_ALLOWANCE, PLANS, type PlanSpec } from "./accounts.ts";
import { unwrapKey, utf8, wrapKey } from "./crypto.ts";
import { HttpError, type Actor, type Ctx, type Env } from "./types.ts";
import { audit, iso, json, readJson } from "./util.ts";

export async function isPlatformAdmin(ctx: Ctx, actor: Actor | null | undefined): Promise<boolean> {
  if (!actor) return false;
  if (actor.email && ctx.env.PLATFORM_ADMIN_EMAILS) {
    const allow = ctx.env.PLATFORM_ADMIN_EMAILS.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (allow.includes(actor.email.toLowerCase())) return true;
  }
  const acc = await ctx.env.DB.prepare("SELECT is_platform_admin FROM accounts WHERE id=? OR email=?")
    .bind(actor.sub, (actor.email || "").toLowerCase()).first<{ is_platform_admin: number }>();
  return acc?.is_platform_admin === 1;
}

async function requirePlatformAdmin(ctx: Ctx, req: Request): Promise<Actor> {
  const actor = await actorFromRequest(req, ctx);
  if (!(await isPlatformAdmin(ctx, actor))) throw new HttpError(403, "platform_admin_only", "Platform operator access required.");
  return actor;
}

export async function listPlatformTenants(ctx: Ctx, req: Request): Promise<Response> {
  await requirePlatformAdmin(ctx, req);
  const month = currentMonth(ctx.now);
  const { results: tenants } = await ctx.env.DB.prepare(
    "SELECT id, name, plan, seat_limit, billing_email, jurisdiction, created_at, suspended_at, support_grant_until, max_checkins_month FROM tenants ORDER BY created_at DESC LIMIT 500",
  ).all<{ id: string; name: string; plan: string; seat_limit: number | null; billing_email: string | null; jurisdiction: string; created_at: number; suspended_at: number | null; support_grant_until: number | null; max_checkins_month: number | null }>();

  const out = [];
  for (const t of tenants) {
    const devRow = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE tenant_id=? AND status='active'").bind(t.id).first<{ n: number }>();
    const admRow = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM admins WHERE tenant_id=?").bind(t.id).first<{ n: number }>();
    const usgRow = await ctx.env.DB.prepare("SELECT checkins, webhook_deliveries, archive_bytes FROM tenant_usage WHERE tenant_id=? AND month=?").bind(t.id, month).first<{ checkins: number; webhook_deliveries: number; archive_bytes: number }>();
    const active = devRow?.n ?? 0;
    out.push({
      id: t.id, name: t.name, plan: t.plan, seat_limit: t.seat_limit,
      max_checkins_month: t.max_checkins_month ?? null,
      billing_email: t.billing_email, jurisdiction: t.jurisdiction,
      created_at: iso(t.created_at), suspended: Boolean(t.suspended_at),
      support_granted: Boolean(t.support_grant_until && t.support_grant_until > ctx.now),
      support_grant_until: t.support_grant_until && t.support_grant_until > ctx.now ? iso(t.support_grant_until) : null,
      admins: admRow?.n ?? 0, active_devices: active,
      billable_devices: Math.max(0, active - FREE_DEVICE_ALLOWANCE),
      usage: { month, checkins: usgRow?.checkins ?? 0, webhook_deliveries: usgRow?.webhook_deliveries ?? 0, archive_bytes: usgRow?.archive_bytes ?? 0 },
    });
  }
  return json({ month, free_devices: FREE_DEVICE_ALLOWANCE, tenants: out });
}

export async function getPlatformSupportDiagnostics(ctx: Ctx, req: Request, tenantId: string): Promise<Response> {
  const actor = await requirePlatformAdmin(ctx, req);
  const t = await ctx.env.DB.prepare("SELECT id, name, support_grant_until, support_grant_by FROM tenants WHERE id=?")
    .bind(tenantId).first<{ id: string; name: string; support_grant_until: number | null; support_grant_by: string | null }>();
  if (!t) throw new HttpError(404, "no_tenant");
  if (!t.support_grant_until || t.support_grant_until <= ctx.now)
    throw new HttpError(403, "support_consent_required", "This organisation has not granted active support access.");
  const { results: devices } = await ctx.env.DB.prepare("SELECT id, ring, status, key_type, identity_mode, last_seen FROM devices WHERE tenant_id=? LIMIT 200")
    .bind(tenantId).all();
  await audit(ctx, tenantId, `platform:${actor.email}`, "platform.support.inspect", `granted by ${t.support_grant_by}`);
  return json({ tenant_id: t.id, name: t.name, grant_until: iso(t.support_grant_until), devices });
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

const SETTING_KEYS = [
  "active_billing_provider", "free_device_allowance",
  "stripe_secret_key", "stripe_webhook_secret", "stripe_price_pro", "stripe_price_enterprise",
  "paddle_api_key", "paddle_webhook_secret", "paddle_price_pro", "paddle_price_enterprise",
] as const;
export type PlatformSettingKey = typeof SETTING_KEYS[number];

export async function getPlatformSetting(ctx: Ctx, key: PlatformSettingKey): Promise<string | null> {
  const row = await ctx.env.DB.prepare("SELECT value_enc FROM platform_settings WHERE key=?")
    .bind(key).first<{ value_enc: string }>().catch(() => null);
  if (!row) return null;
  if (!ctx.env.MASTER_KEY) return null;
  try {
    const raw = await unwrapKey(ctx.env.MASTER_KEY, row.value_enc, `platform:${key}`);
    return new TextDecoder().decode(raw);
  } catch { return null; }
}

async function setPlatformSetting(ctx: Ctx, key: PlatformSettingKey, value: string, actorEmail: string): Promise<void> {
  if (!ctx.env.MASTER_KEY) throw new HttpError(500, "no_master_key", "MASTER_KEY is required to store encrypted settings.");
  const enc = await wrapKey(ctx.env.MASTER_KEY, utf8(value), `platform:${key}`);
  await ctx.env.DB.prepare(
    "INSERT INTO platform_settings (key, value_enc, updated_at, updated_by) VALUES (?,?,?,?) " +
    "ON CONFLICT(key) DO UPDATE SET value_enc=excluded.value_enc, updated_at=excluded.updated_at, updated_by=excluded.updated_by",
  ).bind(key, enc, ctx.now, actorEmail).run();
}

export async function getPlatformBillingConfig(ctx: Ctx, req: Request): Promise<Response> {
  await requirePlatformAdmin(ctx, req);
  const env = ctx.env as unknown as Record<string, string | undefined>;
  const [active, freeAllow, sKey, sWh, sPro, sEnt, pKey, pWh, pPro, pEnt] = await Promise.all([
    getPlatformSetting(ctx, "active_billing_provider"),
    getPlatformSetting(ctx, "free_device_allowance"),
    getPlatformSetting(ctx, "stripe_secret_key"),
    getPlatformSetting(ctx, "stripe_webhook_secret"),
    getPlatformSetting(ctx, "stripe_price_pro"),
    getPlatformSetting(ctx, "stripe_price_enterprise"),
    getPlatformSetting(ctx, "paddle_api_key"),
    getPlatformSetting(ctx, "paddle_webhook_secret"),
    getPlatformSetting(ctx, "paddle_price_pro"),
    getPlatformSetting(ctx, "paddle_price_enterprise"),
  ]);
  const stripePricePro = sPro || env.STRIPE_PRICE_PRO || "";
  const stripePriceEnt = sEnt || env.STRIPE_PRICE_ENTERPRISE || "";
  const paddlePricePro = pPro || env.PADDLE_PRICE_PRO || "";
  const paddlePriceEnt = pEnt || env.PADDLE_PRICE_ENTERPRISE || "";
  return json({
    active_provider: active || (env.STRIPE_SECRET_KEY ? "stripe" : env.PADDLE_API_KEY ? "paddle" : "none"),
    free_device_allowance: freeAllow ? Number(freeAllow) : FREE_DEVICE_ALLOWANCE,
    providers: {
      stripe: {
        name: "Stripe",
        configured: Boolean(sKey || env.STRIPE_SECRET_KEY),
        has_webhook: Boolean(sWh || env.STRIPE_WEBHOOK_SECRET),
        has_prices: Boolean(stripePricePro || stripePriceEnt),
        price_pro: stripePricePro,
        price_enterprise: stripePriceEnt,
        webhook_path: "/v1/billing/webhook",
      },
      paddle: {
        name: "Paddle (Merchant of Record)",
        configured: Boolean(pKey || env.PADDLE_API_KEY),
        has_webhook: Boolean(pWh || env.PADDLE_WEBHOOK_SECRET),
        has_prices: Boolean(paddlePricePro || paddlePriceEnt),
        price_pro: paddlePricePro,
        price_enterprise: paddlePriceEnt,
        webhook_path: "/v1/billing/paddle-webhook",
      },
    },
  });
}

export async function putPlatformBillingConfig(ctx: Ctx, req: Request): Promise<Response> {
  const actor = await requirePlatformAdmin(ctx, req);
  const b = await readJson(req, 16 * 1024);
  if (b.active_provider !== undefined) {
    const v = String(b.active_provider);
    if (!["none", "stripe", "paddle"].includes(v)) throw new HttpError(400, "bad_field", "active_provider must be none, stripe, or paddle");
    await setPlatformSetting(ctx, "active_billing_provider", v, actor.email || actor.sub);
  }
  if (b.free_device_allowance !== undefined) {
    const n = Number(b.free_device_allowance);
    if (!Number.isInteger(n) || n < 0 || n > 10000) throw new HttpError(400, "bad_field", "free_device_allowance must be 0..10000");
    await setPlatformSetting(ctx, "free_device_allowance", String(n), actor.email || actor.sub);
  }
  const secretFields: PlatformSettingKey[] = [
    "stripe_secret_key", "stripe_webhook_secret", "stripe_price_pro", "stripe_price_enterprise",
    "paddle_api_key", "paddle_webhook_secret", "paddle_price_pro", "paddle_price_enterprise",
  ];
  for (const k of secretFields) {
    if (typeof b[k] === "string" && b[k].trim().length > 0) {
      await setPlatformSetting(ctx, k, b[k].trim(), actor.email || actor.sub);
    }
  }
  return getPlatformBillingConfig(ctx, req);
}
