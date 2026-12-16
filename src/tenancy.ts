// Per-tenant D1 database routing and data-residency / jurisdiction helpers.
// Shared tenants store data in `env.DB`; dedicated tenants (`tenants.db_binding = "DB_..."`) keep
// devices, nonces, policies, device_actions and audit rows exclusively in their own D1 / SQLite DB.
import { HttpError, type Ctx, type D1Like, type Env, type Jurisdiction } from "./types.ts";

export const JURISDICTIONS: readonly Jurisdiction[] = ["global", "eu", "uk", "us", "fedramp"];
export const DB_BINDING_RE = /^DB_[A-Z0-9_]{1,48}$/;

export function parseJurisdiction(v: unknown): Jurisdiction {
  if (typeof v !== "string" || !(JURISDICTIONS as readonly string[]).includes(v))
    throw new HttpError(400, "bad_field", `jurisdiction must be one of ${JURISDICTIONS.join(", ")}`);
  return v as Jurisdiction;
}

/** Cloudflare D1 / Durable Object location hint corresponding to a tenant's jurisdiction. */
export function locationHintFor(j?: string | null): string | undefined {
  if (j === "eu" || j === "uk") return "weur";
  if (j === "us" || j === "fedramp") return "enam";
  return undefined;
}

/** Hard Cloudflare Durable Object jurisdiction boundary where supported by the runtime. */
export function doJurisdictionFor(j?: string | null): "eu" | "fedramp" | undefined {
  if (j === "eu" || j === "fedramp") return j;
  return undefined;
}

export interface TenantRef {
  id: string;
  name: string;
  created_at?: number;
  signing_mode: "service" | "byo";
  signing_pub: string;
  rings: string;
  jurisdiction?: Jurisdiction;
  db_binding?: string | null;
}

function isD1(v: unknown): v is D1Like {
  return !!v && typeof v === "object" && typeof (v as D1Like).prepare === "function";
}

export function lookupDedicatedDb(env: Env, binding: string): D1Like | null {
  if (!DB_BINDING_RE.test(binding)) return null;
  const fromMap = env.TENANT_DBS?.[binding];
  if (isD1(fromMap)) return fromMap;
  const direct = (env as unknown as Record<string, unknown>)[binding];
  return isD1(direct) ? direct : null;
}

export function validateDbBinding(env: Env, v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !DB_BINDING_RE.test(v))
    throw new HttpError(400, "bad_field", "db_binding must match DB_[A-Z0-9_]+");
  if (!lookupDedicatedDb(env, v))
    throw new HttpError(400, "unknown_db_binding", `dedicated database binding ${v} is not configured`);
  return v;
}

/** Resolve the data-plane database for a tenant and ensure its FK anchor row exists when dedicated. */
export async function tenantDb(ctx: Ctx, t: TenantRef): Promise<D1Like> {
  if (!t.db_binding) return ctx.env.DB;
  const db = lookupDedicatedDb(ctx.env, t.db_binding);
  if (!db) throw new HttpError(503, "tenant_db_unavailable", `dedicated database ${t.db_binding} is not bound`);
  // Foreign keys in migrations (`REFERENCES tenants(id)`) require a stub row in the dedicated DB;
  // `signing_priv` stays null so wrapped signing keys never leave the control-plane table.
  await db.prepare(
    "INSERT OR IGNORE INTO tenants (id, name, created_at, signing_mode, signing_pub, signing_priv, rings, next_serial, jurisdiction, db_binding) VALUES (?,?,?,?,?,NULL,?,1,?,?)",
  ).bind(t.id, t.name, t.created_at ?? ctx.now, t.signing_mode, t.signing_pub, t.rings, t.jurisdiction ?? "global", t.db_binding).run();
  return db;
}

export async function tenantDbById(ctx: Ctx, tenantId: string): Promise<{ db: D1Like; tenant: TenantRef }> {
  const t = await ctx.env.DB.prepare(
    "SELECT id, name, created_at, signing_mode, signing_pub, rings, jurisdiction, db_binding FROM tenants WHERE id=?",
  ).bind(tenantId).first<TenantRef>();
  if (!t) throw new HttpError(404, "no_tenant");
  return { db: await tenantDb(ctx, t), tenant: t };
}
