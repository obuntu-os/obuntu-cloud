// Optional Stripe Checkout, Customer Portal, and HMAC-SHA256 verified webhook handler.
// Active only when SAAS_MODE="1" and STRIPE_SECRET_KEY + STRIPE_WEBHOOK_SECRET are configured.
// Completely dormant in self-hosted mode and free/manual SaaS deployments.
import { hex, timingSafeEqual, utf8 } from "./crypto.ts";
import { isSaasMode, PLANS, type PlanSpec } from "./accounts.ts";
import { getPlatformSetting } from "./platform.ts";
import { HttpError, type Ctx, type Env } from "./types.ts";
import { audit, json, readJson } from "./util.ts";

const STRIPE_API = "https://api.stripe.com/v1";
const WEBHOOK_TOLERANCE_SEC = 300;

export const isStripeConfigured = (env: Env) =>
  isSaasMode(env) && Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);

export async function verifyStripeSignature(rawBody: string, sigHeader: string, secret: string, nowMs: number): Promise<boolean> {
  if (!sigHeader || !secret) return false;
  const parts = sigHeader.split(",").map((s) => s.trim());
  let ts = "";
  const v1s: string[] = [];
  for (const p of parts) {
    const i = p.indexOf("=");
    if (i <= 0) continue;
    const k = p.slice(0, i), v = p.slice(i + 1);
    if (k === "t") ts = v;
    else if (k === "v1") v1s.push(v);
  }
  if (!/^\d{9,12}$/.test(ts) || !v1s.length) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - Number(ts)) > WEBHOOK_TOLERANCE_SEC) return false;
  const key = await crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(`${ts}.${rawBody}`))));
  const macBytes = utf8(mac);
  return v1s.some((sig) => timingSafeEqual(utf8(sig.toLowerCase()), macBytes));
}

function priceForPlan(env: Env, plan: PlanSpec["id"]): string {
  if (plan === "usage" && env.STRIPE_PRICE_USAGE) return env.STRIPE_PRICE_USAGE;
  if (plan === "team" && env.STRIPE_PRICE_TEAM) return env.STRIPE_PRICE_TEAM;
  if (plan === "enterprise" && env.STRIPE_PRICE_ENTERPRISE) return env.STRIPE_PRICE_ENTERPRISE;
  throw new HttpError(400, "stripe_price_missing", `No Stripe price configured for plan "${plan}".`);
}

function planForPrice(env: Env, priceId: string): PlanSpec["id"] | null {
  if (priceId && priceId === env.STRIPE_PRICE_USAGE) return "usage";
  if (priceId && priceId === env.STRIPE_PRICE_TEAM) return "team";
  if (priceId && priceId === env.STRIPE_PRICE_ENTERPRISE) return "enterprise";
  return null;
}

export async function createCheckoutSession(ctx: Ctx, tenantId: string, actorLabel: string, body: Record<string, unknown>, http: typeof fetch = fetch) {
  const secretKey = ctx.env.STRIPE_SECRET_KEY || await getPlatformSetting(ctx, "stripe_secret_key");
  if (!isSaasMode(ctx.env) || !secretKey)
    throw new HttpError(400, "billing_not_configured", "Stripe billing is not configured on this server.");
  const plan = String(body.plan ?? "") as PlanSpec["id"];
  if (plan !== "usage" && plan !== "team" && plan !== "enterprise") throw new HttpError(400, "bad_field", "plan must be usage, team, or enterprise");
  const price = (plan === "enterprise" ? (await getPlatformSetting(ctx, "stripe_price_enterprise")) : (await getPlatformSetting(ctx, "stripe_price_pro"))) || priceForPlan(ctx.env, plan);
  const t = await ctx.env.DB.prepare("SELECT name, billing_email FROM tenants WHERE id=?").bind(tenantId).first<{ name: string; billing_email: string | null }>();
  if (!t) throw new HttpError(404, "no_tenant");
  const base = (ctx.env.PUBLIC_URL || "https://cloud.obuntu.dev").replace(/\/$/, "");
  const form = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: `${base}/#/users?billing=success`,
    cancel_url: `${base}/#/users?billing=cancelled`,
    client_reference_id: tenantId,
    "metadata[tenant_id]": tenantId,
    "metadata[plan]": plan,
  });
  if (t.billing_email) form.set("customer_email", t.billing_email);
  const res = await http(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${secretKey}`, "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!res.ok) throw new HttpError(502, "stripe_error", `Stripe returned HTTP ${res.status}`);
  const data = await res.json() as { id: string; url: string };
  await audit(ctx, tenantId, actorLabel, "billing.checkout.create", `${plan} (${data.id})`);
  return { id: data.id, url: data.url };
}

export async function handleStripeWebhook(ctx: Ctx, req: Request): Promise<Response> {
  const whSecret = ctx.env.STRIPE_WEBHOOK_SECRET || await getPlatformSetting(ctx, "stripe_webhook_secret");
  if (!whSecret) throw new HttpError(404, "not_found");
  const raw = await req.text();
  if (raw.length > 256 * 1024) throw new HttpError(413, "too_large");
  const sig = req.headers.get("stripe-signature") ?? "";
  if (!(await verifyStripeSignature(raw, sig, whSecret, ctx.now)))
    throw new HttpError(400, "bad_signature", "Invalid Stripe webhook signature.");

  let ev: { type?: string; data?: { object?: Record<string, any> } };
  try { ev = JSON.parse(raw); } catch { throw new HttpError(400, "bad_json"); }
  const obj = ev.data?.object ?? {};

  if (ev.type === "checkout.session.completed") {
    const tenantId = String(obj.metadata?.tenant_id ?? obj.client_reference_id ?? "");
    const plan = String(obj.metadata?.plan ?? "") as PlanSpec["id"];
    if (tenantId && (plan === "usage" || plan === "team" || plan === "enterprise")) {
      const seatLimit = PLANS[plan].seat_limit;
      const email = typeof obj.customer_details?.email === "string" ? obj.customer_details.email.toLowerCase() : null;
      const customerId = typeof obj.customer === "string" ? obj.customer : null;
      const subId = typeof obj.subscription === "string" ? obj.subscription : null;
      await ctx.env.DB.prepare("UPDATE tenants SET plan=?, seat_limit=?, billing_email=COALESCE(?, billing_email), stripe_customer_id=COALESCE(?, stripe_customer_id), stripe_subscription_id=COALESCE(?, stripe_subscription_id) WHERE id=?")
        .bind(plan, seatLimit, email, customerId, subId, tenantId).run();
      await audit(ctx, tenantId, "stripe:webhook", "tenant.plan.update", `${plan} (checkout.session.completed)`);
    }
  } else if (ev.type === "customer.subscription.updated") {
    const tenantId = String(obj.metadata?.tenant_id ?? "");
    const priceId = String(obj.items?.data?.[0]?.price?.id ?? "");
    const mapped = planForPrice(ctx.env, priceId);
    if (tenantId && mapped) {
      await ctx.env.DB.prepare("UPDATE tenants SET plan=?, seat_limit=? WHERE id=?")
        .bind(mapped, PLANS[mapped].seat_limit, tenantId).run();
      await audit(ctx, tenantId, "stripe:webhook", "tenant.plan.update", `${mapped} (subscription.updated)`);
    }
  } else if (ev.type === "customer.subscription.deleted") {
    const tenantId = String(obj.metadata?.tenant_id ?? "");
    if (tenantId) {
      await ctx.env.DB.prepare("UPDATE tenants SET plan='free', seat_limit=? WHERE id=?")
        .bind(PLANS.free.seat_limit, tenantId).run();
      await audit(ctx, tenantId, "stripe:webhook", "tenant.plan.update", "free (subscription.deleted)");
    }
  }
  return json({ received: true });
}

export async function verifyPaddleSignature(rawBody: string, sigHeader: string, secret: string, nowMs: number): Promise<boolean> {
  if (!sigHeader || !secret) return false;
  let ts = "";
  const h1s: string[] = [];
  for (const p of sigHeader.split(";").map((s) => s.trim())) {
    const i = p.indexOf("=");
    if (i <= 0) continue;
    const k = p.slice(0, i), v = p.slice(i + 1);
    if (k === "ts") ts = v;
    else if (k === "h1") h1s.push(v);
  }
  if (!/^\d{9,12}$/.test(ts) || !h1s.length) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - Number(ts)) > WEBHOOK_TOLERANCE_SEC) return false;
  const key = await crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(`${ts}:${rawBody}`))));
  const macBytes = utf8(mac);
  return h1s.some((sig) => timingSafeEqual(utf8(sig.toLowerCase()), macBytes));
}

export async function handlePaddleWebhook(ctx: Ctx, req: Request): Promise<Response> {
  const env = ctx.env as unknown as Record<string, string | undefined>;
  const whSecret = env.PADDLE_WEBHOOK_SECRET || await getPlatformSetting(ctx, "paddle_webhook_secret");
  if (!whSecret) throw new HttpError(404, "not_found");
  const raw = await req.text();
  if (raw.length > 256 * 1024) throw new HttpError(413, "too_large");
  const sig = req.headers.get("paddle-signature") ?? "";
  if (!(await verifyPaddleSignature(raw, sig, whSecret, ctx.now)))
    throw new HttpError(400, "bad_signature", "Invalid Paddle webhook signature.");

  let ev: { event_type?: string; data?: Record<string, any> };
  try { ev = JSON.parse(raw); } catch { throw new HttpError(400, "bad_json"); }
  const data = ev.data ?? {};
  const tenantId = String(data.custom_data?.tenant_id ?? "");
  const plan = String(data.custom_data?.plan ?? "") as PlanSpec["id"];

  if ((ev.event_type === "subscription.activated" || ev.event_type === "subscription.updated") && tenantId && (plan === "usage" || plan === "team" || plan === "enterprise")) {
    await ctx.env.DB.prepare("UPDATE tenants SET plan=?, seat_limit=? WHERE id=?")
      .bind(plan, PLANS[plan].seat_limit, tenantId).run();
    await audit(ctx, tenantId, "paddle:webhook", "tenant.plan.update", `${plan} (${ev.event_type})`);
  } else if (ev.event_type === "subscription.canceled" && tenantId) {
    await ctx.env.DB.prepare("UPDATE tenants SET plan='free', seat_limit=? WHERE id=?")
      .bind(PLANS.free.seat_limit, tenantId).run();
    await audit(ctx, tenantId, "paddle:webhook", "tenant.plan.update", "free (subscription.canceled)");
  }
  return json({ received: true });
}
