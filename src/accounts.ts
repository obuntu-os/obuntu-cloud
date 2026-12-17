// Built-in email+password accounts, self-service company signup, one-time team invites,
// and optional SaaS plan / seat-limit enforcement (completely disabled in self-hosted mode).
import { b64, minisignFingerprint, newSigningKey, randomBytes, randomId, sha256hex, timingSafeEqual, unb64, utf8, wrapKey } from "./crypto.ts";
import { locationHintFor, parseJurisdiction, tenantDb } from "./tenancy.ts";
import { normaliseRole } from "./roles.ts";
import { HttpError, type Actor, type Ctx, type Env, type Role } from "./types.ts";
import { audit, iso, json, NAME_RE, readJson, str } from "./util.ts";

export const ACCOUNT_ISSUER = "obuntu-cloud://accounts";
const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,}$/;
const PBKDF2_ITERS = 100_000;
const DAY = 86_400_000;

export const FREE_DEVICE_ALLOWANCE = 5;

export interface PlanSpec {
  id: "free" | "usage" | "team" | "enterprise" | "selfhost";
  label: string;
  seat_limit: number | null;
}

export const PLANS: Record<PlanSpec["id"], PlanSpec> = {
  free: { id: "free", label: "Free (up to 5 devices)", seat_limit: FREE_DEVICE_ALLOWANCE },
  usage: { id: "usage", label: "Usage-based (5 free, then metered)", seat_limit: null },
  team: { id: "team", label: "Team (up to 250 devices)", seat_limit: 250 },
  enterprise: { id: "enterprise", label: "Enterprise (unlimited)", seat_limit: null },
  selfhost: { id: "selfhost", label: "Self-hosted", seat_limit: null },
};

export const currentMonth = (nowMs: number) => new Date(nowMs).toISOString().slice(0, 7);

export async function recordUsage(ctx: Ctx, tenantId: string, delta: { checkins?: number; webhook_deliveries?: number; archive_bytes?: number }): Promise<void> {
  const month = currentMonth(ctx.now);
  await ctx.env.DB.prepare(
    `INSERT INTO tenant_usage (tenant_id, month, checkins, webhook_deliveries, archive_bytes, updated_at)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(tenant_id, month) DO UPDATE SET
       checkins = checkins + excluded.checkins,
       webhook_deliveries = webhook_deliveries + excluded.webhook_deliveries,
       archive_bytes = archive_bytes + excluded.archive_bytes,
       updated_at = excluded.updated_at`,
  ).bind(tenantId, month, delta.checkins ?? 0, delta.webhook_deliveries ?? 0, delta.archive_bytes ?? 0, ctx.now).run();
}

export async function getTenantUsage(ctx: Ctx, tenantId: string, activeDevices: number) {
  const month = currentMonth(ctx.now);
  const row = await ctx.env.DB.prepare("SELECT checkins, webhook_deliveries, archive_bytes FROM tenant_usage WHERE tenant_id=? AND month=?")
    .bind(tenantId, month).first<{ checkins: number; webhook_deliveries: number; archive_bytes: number }>();
  return {
    month,
    active_devices: activeDevices,
    free_devices: FREE_DEVICE_ALLOWANCE,
    billable_devices: Math.max(0, activeDevices - FREE_DEVICE_ALLOWANCE),
    checkins: row?.checkins ?? 0,
    webhook_deliveries: row?.webhook_deliveries ?? 0,
    archive_bytes: row?.archive_bytes ?? 0,
  };
}

export const isSaasMode = (env: Env) => env.SAAS_MODE === "1";

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 10 || password.length > 256)
    throw new HttpError(400, "weak_password", "Password must be between 10 and 256 characters.");
  const salt = randomBytes(16);
  const key = await crypto.subtle.importKey("raw", utf8(password), "PBKDF2", false, ["deriveBits"]);
  const derived = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: PBKDF2_ITERS }, key, 256));
  return `pbkdf2_sha256$${PBKDF2_ITERS}$${b64(salt)}$${b64(derived)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iters = Number(parts[1]);
  if (!Number.isInteger(iters) || iters < 10_000 || iters > 1_000_000) return false;
  let salt: Uint8Array, expected: Uint8Array;
  try { salt = unb64(parts[2]); expected = unb64(parts[3]); } catch { return false; }
  const key = await crypto.subtle.importKey("raw", utf8(password), "PBKDF2", false, ["deriveBits"]);
  const derived = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: iters }, key, expected.length * 8));
  return timingSafeEqual(derived, expected);
}

const b64u = (b: Uint8Array) => b64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function signupCompany(ctx: Ctx, body: Record<string, unknown>): Promise<{ actor: Actor; tenant_id: string; name: string; fingerprint: string }> {
  if (ctx.env.ALLOW_SIGNUP !== "1") throw new HttpError(403, "signup_disabled", "Self-service sign-up is disabled on this server.");
  const company = str(body.company, "company", NAME_RE, 80);
  const email = str(body.email, "email", EMAIL_RE, 254).toLowerCase();
  const password = String(body.password ?? "");
  const name = body.name === undefined || body.name === "" ? "" : str(body.name, "name", NAME_RE, 80);
  const jurisdiction = body.jurisdiction === undefined ? "global" : parseJurisdiction(body.jurisdiction);

  const existing = await ctx.env.DB.prepare("SELECT id FROM accounts WHERE email=?").bind(email).first<{ id: string }>();
  if (existing) throw new HttpError(409, "email_exists", "An account with this email already exists. Sign in instead.");
  const countRow = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first<{ n: number }>();
  const isFirstUser = (countRow?.n ?? 0) === 0 ? 1 : 0;

  const pwHash = await hashPassword(password);
  const accountId = randomId();
  const tenantId = randomId();
  const k = await newSigningKey();
  const priv = await wrapKey(ctx.env.MASTER_KEY, k.pkcs8, tenantId);
  const plan: PlanSpec["id"] = isSaasMode(ctx.env) ? "free" : "selfhost";
  const seatLimit = PLANS[plan].seat_limit;

  await ctx.env.DB.prepare("INSERT INTO accounts (id, email, name, password_hash, created_at, is_platform_admin) VALUES (?,?,?,?,?,?)")
    .bind(accountId, email, name, pwHash, ctx.now, isFirstUser).run();
  await ctx.env.DB.prepare(
    "INSERT INTO tenants (id, name, created_at, signing_mode, signing_pub, signing_priv, jurisdiction, plan, seat_limit, billing_email) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).bind(tenantId, company, ctx.now, "service", k.pubLine, priv, jurisdiction, plan, seatLimit, email).run();
  await ctx.env.DB.prepare("INSERT INTO admins (id, tenant_id, issuer, sub, email, role, created_at) VALUES (?,?,?,?,?,?,?)")
    .bind(randomId(), tenantId, ACCOUNT_ISSUER, accountId, email, "owner", ctx.now).run();

  const db = await tenantDb(ctx, { id: tenantId, name: company, created_at: ctx.now, signing_mode: "service", signing_pub: k.pubLine, rings: '{"standard":0}', jurisdiction });
  await audit(ctx, tenantId, email, "tenant.create", `${company} (${plan}, ${jurisdiction})`, db);
  return {
    actor: { issuer: ACCOUNT_ISSUER, sub: accountId, email },
    tenant_id: tenantId,
    name: company,
    fingerprint: await minisignFingerprint(k.pubLine),
  };
}

export async function loginPassword(ctx: Ctx, body: Record<string, unknown>): Promise<Actor> {
  const email = str(body.email, "email", EMAIL_RE, 254).toLowerCase();
  const password = String(body.password ?? "");
  if (!password || password.length > 256) throw new HttpError(401, "bad_credentials");
  const acc = await ctx.env.DB.prepare("SELECT id, email, password_hash, disabled_at FROM accounts WHERE email=?")
    .bind(email).first<{ id: string; email: string; password_hash: string; disabled_at: number | null }>();
  if (!acc || acc.disabled_at) throw new HttpError(401, "bad_credentials");
  if (!(await verifyPassword(password, acc.password_hash))) throw new HttpError(401, "bad_credentials");
  return { issuer: ACCOUNT_ISSUER, sub: acc.id, email: acc.email };
}

export async function createInvite(ctx: Ctx, tenantId: string, actorLabel: string, body: Record<string, unknown>) {
  const email = str(body.email, "email", EMAIL_RE, 254).toLowerCase();
  const role = normaliseRole(body.role);
  if (!role) throw new HttpError(400, "bad_field", "invalid role");
  const ttlDays = body.ttl_days === undefined ? 7 : Number(body.ttl_days);
  if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 30) throw new HttpError(400, "bad_field", "ttl_days must be 1..30");
  const id = randomId();
  const token = b64u(randomBytes(24));
  const tokenHash = await sha256hex(token);
  const expiresAt = ctx.now + ttlDays * DAY;
  await ctx.env.DB.prepare(
    "INSERT INTO invites (id, tenant_id, email, role, token_hash, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
  ).bind(id, tenantId, email, role, tokenHash, actorLabel, ctx.now, expiresAt).run();
  await audit(ctx, tenantId, actorLabel, "invite.create", `${email} (${role})`);
  return { id, email, role, token, expires_at: iso(expiresAt) };
}

export async function listInvites(ctx: Ctx, tenantId: string) {
  const { results } = await ctx.env.DB.prepare(
    "SELECT id, email, role, created_by, created_at, expires_at, accepted_at FROM invites WHERE tenant_id=? ORDER BY created_at DESC LIMIT 200",
  ).bind(tenantId).all<{ id: string; email: string; role: Role; created_by: string; created_at: number; expires_at: number; accepted_at: number | null }>();
  return results.map((r) => ({
    id: r.id, email: r.email, role: r.role, created_by: r.created_by,
    created_at: iso(r.created_at), expires_at: iso(r.expires_at),
    accepted_at: r.accepted_at ? iso(r.accepted_at) : null,
    expired: !r.accepted_at && r.expires_at <= ctx.now,
  }));
}

export async function revokeInvite(ctx: Ctx, tenantId: string, actorLabel: string, inviteId: string) {
  const r = await ctx.env.DB.prepare("DELETE FROM invites WHERE id=? AND tenant_id=? AND accepted_at IS NULL").bind(inviteId, tenantId).run();
  if (!r.meta.changes) throw new HttpError(404, "not_found");
  await audit(ctx, tenantId, actorLabel, "invite.revoke", inviteId);
  return { ok: true };
}

export async function acceptInvite(ctx: Ctx, body: Record<string, unknown>): Promise<{ actor: Actor; tenant_id: string; role: Role }> {
  const token = str(body.token, "token", /^[A-Za-z0-9_-]{20,80}$/, 80);
  const tokenHash = await sha256hex(token);
  const inv = await ctx.env.DB.prepare(
    "SELECT id, tenant_id, email, role, expires_at, accepted_at FROM invites WHERE token_hash=?",
  ).bind(tokenHash).first<{ id: string; tenant_id: string; email: string; role: Role; expires_at: number; accepted_at: number | null }>();
  if (!inv || inv.accepted_at || inv.expires_at <= ctx.now)
    throw new HttpError(400, "invalid_invite", "This invitation is invalid or has expired.");

  const password = String(body.password ?? "");
  const name = body.name === undefined || body.name === "" ? "" : str(body.name, "name", NAME_RE, 80);
  let acc = await ctx.env.DB.prepare("SELECT id, email, password_hash, disabled_at FROM accounts WHERE email=?")
    .bind(inv.email).first<{ id: string; email: string; password_hash: string; disabled_at: number | null }>();

  let accountId: string;
  if (acc) {
    if (acc.disabled_at) throw new HttpError(403, "account_disabled");
    if (!(await verifyPassword(password, acc.password_hash)))
      throw new HttpError(401, "bad_credentials", "Enter your existing account password to accept this invite.");
    accountId = acc.id;
  } else {
    const pwHash = await hashPassword(password);
    accountId = randomId();
    await ctx.env.DB.prepare("INSERT INTO accounts (id, email, name, password_hash, created_at) VALUES (?,?,?,?,?)")
      .bind(accountId, inv.email, name, pwHash, ctx.now).run();
  }

  const existingMember = await ctx.env.DB.prepare("SELECT id FROM admins WHERE tenant_id=? AND issuer=? AND sub=?")
    .bind(inv.tenant_id, ACCOUNT_ISSUER, accountId).first<{ id: string }>();
  if (existingMember) {
    await ctx.env.DB.prepare("UPDATE admins SET role=? WHERE id=?").bind(inv.role, existingMember.id).run();
  } else {
    await ctx.env.DB.prepare("INSERT INTO admins (id, tenant_id, issuer, sub, email, role, created_at) VALUES (?,?,?,?,?,?,?)")
      .bind(randomId(), inv.tenant_id, ACCOUNT_ISSUER, accountId, inv.email, inv.role, ctx.now).run();
  }
  await ctx.env.DB.prepare("UPDATE invites SET accepted_at=? WHERE id=?").bind(ctx.now, inv.id).run();
  await audit(ctx, inv.tenant_id, inv.email, "invite.accept", `${inv.email} (${inv.role})`);
  return { actor: { issuer: ACCOUNT_ISSUER, sub: accountId, email: inv.email }, tenant_id: inv.tenant_id, role: inv.role };
}

export async function enforceSeatLimit(ctx: Ctx, tenantId: string, db = ctx.env.DB): Promise<void> {
  if (!isSaasMode(ctx.env)) return;
  const t = await ctx.env.DB.prepare("SELECT plan, seat_limit FROM tenants WHERE id=?").bind(tenantId).first<{ plan: string; seat_limit: number | null }>();
  if (!t || t.seat_limit == null) return;
  const row = await db.prepare("SELECT COUNT(*) AS n FROM devices WHERE tenant_id=? AND status='active'").bind(tenantId).first<{ n: number }>();
  if ((row?.n ?? 0) >= t.seat_limit)
    throw new HttpError(402, "seat_limit_reached", `This organisation has reached its ${t.plan} plan limit of ${t.seat_limit} active devices.`);
}

export async function getTenantPlan(ctx: Ctx, tenantId: string) {
  const t = await ctx.env.DB.prepare("SELECT id, name, plan, seat_limit, billing_email, jurisdiction, db_binding FROM tenants WHERE id=?")
    .bind(tenantId).first<{ id: string; name: string; plan: string; seat_limit: number | null; billing_email: string | null; jurisdiction?: string; db_binding?: string | null }>();
  if (!t) throw new HttpError(404, "no_tenant");
  const db = await tenantDb(ctx, { id: t.id, name: t.name, signing_mode: "service", signing_pub: "", rings: "{}", db_binding: t.db_binding ?? null });
  const row = await db.prepare("SELECT COUNT(*) AS n FROM devices WHERE tenant_id=? AND status='active'").bind(tenantId).first<{ n: number }>();
  const saas = isSaasMode(ctx.env);
  const planId = (saas ? (t.plan in PLANS ? t.plan : "free") : "selfhost") as PlanSpec["id"];
  const activeDevices = row?.n ?? 0;
  const usage = await getTenantUsage(ctx, tenantId, activeDevices);
  return {
    saas_mode: saas,
    stripe_enabled: saas && Boolean(ctx.env.STRIPE_SECRET_KEY && ctx.env.STRIPE_WEBHOOK_SECRET),
    plan: planId,
    label: PLANS[planId].label,
    seat_limit: saas ? t.seat_limit : null,
    active_devices: activeDevices,
    free_devices: FREE_DEVICE_ALLOWANCE,
    billable_devices: usage.billable_devices,
    usage,
    billing_email: t.billing_email ?? null,
    location_hint: locationHintFor((t.jurisdiction as "global") ?? "global") ?? null,
    available_plans: Object.values(PLANS).filter((p) => p.id !== "selfhost"),
  };
}

export async function patchTenantPlan(ctx: Ctx, tenantId: string, actorLabel: string, body: Record<string, unknown>) {
  if (!isSaasMode(ctx.env)) throw new HttpError(400, "selfhost_mode", "Plans are only used in SaaS mode.");
  const plan = String(body.plan ?? "") as PlanSpec["id"];
  if (!(plan in PLANS) || plan === "selfhost") throw new HttpError(400, "bad_field", "plan must be free, usage, team, or enterprise");
  const billingEmail = body.billing_email === undefined ? undefined : (body.billing_email === "" ? null : str(body.billing_email, "billing_email", EMAIL_RE, 254).toLowerCase());
  const seatLimit = PLANS[plan].seat_limit;
  if (billingEmail !== undefined) {
    await ctx.env.DB.prepare("UPDATE tenants SET plan=?, seat_limit=?, billing_email=? WHERE id=?").bind(plan, seatLimit, billingEmail, tenantId).run();
  } else {
    await ctx.env.DB.prepare("UPDATE tenants SET plan=?, seat_limit=? WHERE id=?").bind(plan, seatLimit, tenantId).run();
  }
  await audit(ctx, tenantId, actorLabel, "tenant.plan.update", `${plan} (limit=${seatLimit ?? "unlimited"})`);
  return getTenantPlan(ctx, tenantId);
}
