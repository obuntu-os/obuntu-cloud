// Scheduled D1 / SQLite transient-state garbage collection: keeps `sessions`, `rate_limits`,
// `join_codes`, and `nonces` compact across both control-plane and dedicated per-tenant databases.
import type { Tenant } from "./policy.ts";
import { tenantDb } from "./tenancy.ts";
import type { Ctx, D1Like } from "./types.ts";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

export async function pruneStaleState(ctx: Ctx): Promise<{ sessions: number; rate_limits: number; join_codes: number; nonces: number }> {
  const s = await ctx.env.DB.prepare("DELETE FROM sessions WHERE expires_at < ? OR last_seen < ?")
    .bind(ctx.now, ctx.now - 2 * HOUR).run();
  const r = await ctx.env.DB.prepare("DELETE FROM rate_limits WHERE at < ?")
    .bind(ctx.now - DAY).run();
  const jc = await ctx.env.DB.prepare("DELETE FROM join_codes WHERE expires_at < ?")
    .bind(ctx.now - 7 * DAY).run();

  const seenDbs = new Set<D1Like>([ctx.env.DB]);
  let nonces = (await ctx.env.DB.prepare("DELETE FROM nonces WHERE ts < ?").bind(ctx.now - 10 * MINUTE).run()).meta.changes ?? 0;

  const { results: tenants } = await ctx.env.DB.prepare("SELECT * FROM tenants WHERE db_binding IS NOT NULL").all<Tenant>();
  for (const t of tenants) {
    try {
      const db = await tenantDb(ctx, t);
      if (seenDbs.has(db)) continue;
      seenDbs.add(db);
      nonces += (await db.prepare("DELETE FROM nonces WHERE ts < ?").bind(ctx.now - 10 * MINUTE).run()).meta.changes ?? 0;
    } catch { /* unbound dedicated DB skipped safely */ }
  }

  return {
    sessions: s.meta.changes ?? 0,
    rate_limits: r.meta.changes ?? 0,
    join_codes: jc.meta.changes ?? 0,
    nonces,
  };
}
