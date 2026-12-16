// Per-tenant / per-IP Durable Object guard (`TenantGuard`): absorbs high-frequency device nonces
// and fixed-window rate limits off D1 when `env.GUARD` is bound, and transparently falls back to
// D1 / SQLite (`nonces` and `rate_limits`) when running on Workers Free or self-hosted Node.
import { doJurisdictionFor, locationHintFor } from "./tenancy.ts";
import { HttpError, type Ctx, type D1Like, type GuardNamespaceLike, type GuardStateLike, type Jurisdiction } from "./types.ts";
import { json, readJson } from "./util.ts";

interface RateEntry { n: number; exp: number }

export class TenantGuard {
  private state: GuardStateLike;
  private nonces = new Map<string, number>();
  private rates = new Map<string, RateEntry>();

  constructor(state: GuardStateLike, _env?: unknown) {
    this.state = state;
  }

  private async scheduleSweep(at: number): Promise<void> {
    if (!this.state.storage.getAlarm || !this.state.storage.setAlarm) return;
    const cur = await this.state.storage.getAlarm();
    if (cur === null || at < cur) await this.state.storage.setAlarm(at);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const b = await readJson(req, 4096);
    const now = typeof b.now === "number" ? b.now : Date.now();

    if (url.pathname === "/nonce") {
      const deviceId = String(b.device_id ?? ""), nonce = String(b.nonce ?? "");
      const ttlMs = typeof b.ttl_ms === "number" && b.ttl_ms > 0 ? b.ttl_ms : 600_000;
      const key = `n:${deviceId}:${nonce}`;
      let exp = this.nonces.get(key);
      if (exp === undefined) exp = await this.state.storage.get<number>(key);
      if (exp !== undefined && exp >= now) return json({ ok: false, error: "replay" }, 409);
      const nextExp = now + ttlMs;
      this.nonces.set(key, nextExp);
      await this.state.storage.put(key, nextExp);
      await this.scheduleSweep(nextExp);
      return json({ ok: true });
    }

    if (url.pathname === "/rate") {
      const k = String(b.key ?? "");
      const limit = Number(b.limit ?? 60), seconds = Number(b.seconds ?? 60);
      const win = Math.floor(now / (seconds * 1000));
      const rKey = `r:${k}:${win}`;
      let cur = this.rates.get(rKey);
      if (!cur) cur = await this.state.storage.get<RateEntry>(rKey);
      const exp = (win + 2) * seconds * 1000;
      const entry: RateEntry = { n: (cur?.n ?? 0) + 1, exp };
      this.rates.set(rKey, entry);
      await this.state.storage.put(rKey, entry);
      await this.scheduleSweep(exp);
      if (entry.n > limit) return json({ ok: false, error: "rate_limited", count: entry.n }, 429);
      return json({ ok: true, count: entry.n });
    }

    return json({ error: "not_found" }, 404);
  }

  async alarm(now = Date.now()): Promise<number> {
    const expired: string[] = [];
    let nextAlarm: number | null = null;
    const all = await this.state.storage.list<number | RateEntry>();
    for (const [k, v] of all.entries()) {
      const exp = typeof v === "number" ? v : v?.exp ?? 0;
      if (exp < now) {
        expired.push(k);
        this.nonces.delete(k);
        this.rates.delete(k);
      } else if (nextAlarm === null || exp < nextAlarm) {
        nextAlarm = exp;
      }
    }
    if (expired.length) await this.state.storage.delete(expired);
    if (nextAlarm !== null && this.state.storage.setAlarm) await this.state.storage.setAlarm(nextAlarm);
    return expired.length;
  }
}

function pickNamespace(ns: GuardNamespaceLike, jurisdiction?: Jurisdiction | null): { ns: GuardNamespaceLike; hint?: string } {
  const hard = doJurisdictionFor(jurisdiction);
  if (hard && typeof ns.jurisdiction === "function") return { ns: ns.jurisdiction(hard), hint: locationHintFor(jurisdiction) };
  return { ns, hint: locationHintFor(jurisdiction) };
}

export async function consumeNonce(
  ctx: Ctx,
  tenantId: string,
  deviceId: string,
  nonce: string,
  ts: number,
  ttlMs: number,
  opts: { db?: D1Like; jurisdiction?: Jurisdiction | null; locationHint?: string } = {},
): Promise<void> {
  if (ctx.env.GUARD) {
    const picked = pickNamespace(ctx.env.GUARD, opts.jurisdiction);
    const hint = opts.locationHint ?? picked.hint;
    const id = picked.ns.idFromName(`tenant:${tenantId}`);
    const stub = picked.ns.get(id, hint ? { locationHint: hint } : undefined);
    const r = await stub.fetch("https://guard/nonce", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: deviceId, nonce, ts, now: ctx.now, ttl_ms: ttlMs }),
    });
    if (r.status === 409) throw new HttpError(401, "replay");
    if (!r.ok) throw new HttpError(502, "guard_unavailable");
    return;
  }
  const db = opts.db ?? ctx.env.DB;
  try {
    await db.prepare("INSERT INTO nonces (device_id, nonce, ts) VALUES (?,?,?)").bind(deviceId, nonce, ts).run();
  } catch {
    throw new HttpError(401, "replay");
  }
  await db.prepare("DELETE FROM nonces WHERE device_id=? AND ts<?").bind(deviceId, ctx.now - ttlMs).run();
}

export async function checkRateLimit(
  ctx: Ctx,
  shard: string,
  key: string,
  limit: number,
  seconds: number,
  locationHint?: string,
  jurisdiction?: Jurisdiction | null,
): Promise<void> {
  if (ctx.env.GUARD) {
    const picked = pickNamespace(ctx.env.GUARD, jurisdiction);
    const hint = locationHint ?? picked.hint;
    const id = picked.ns.idFromName(shard);
    const stub = picked.ns.get(id, hint ? { locationHint: hint } : undefined);
    const r = await stub.fetch("https://guard/rate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key, limit, seconds, now: ctx.now }),
    });
    if (r.status === 429) throw new HttpError(429, "rate_limited", "too many requests: wait a minute and try again");
    if (!r.ok) throw new HttpError(502, "guard_unavailable");
    return;
  }
  const win = Math.floor(ctx.now / (seconds * 1000));
  const r = await ctx.env.DB.prepare(
    "INSERT INTO rate_limits (k, win, n, at) VALUES (?,?,1,?) ON CONFLICT(k, win) DO UPDATE SET n = n + 1, at = excluded.at RETURNING n",
  ).bind(key, win, ctx.now).first<{ n: number }>();
  if ((r?.n ?? 1) > limit) throw new HttpError(429, "rate_limited", "too many requests: wait a minute and try again");
  if (Math.random() < 0.02) await ctx.env.DB.prepare("DELETE FROM rate_limits WHERE at < ?").bind(ctx.now - 86_400_000).run().catch(() => {});
}
