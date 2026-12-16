// Durable Object guard (`TenantGuard`): offloads device nonces and rate limits from D1 when
// `env.GUARD` is bound, persists across cold restarts via DO storage, sweeps expired keys on alarm,
// and isolates shards per tenant / IP.
import test from "node:test";
import assert from "node:assert/strict";
import { TenantGuard, checkRateLimit } from "../src/guard.ts";
import type { GuardNamespaceLike, GuardStorageLike } from "../src/types.ts";
import { FakeDevice, makeWorld, newCode, newTenant } from "./helpers.ts";

class MemGuardStorage implements GuardStorageLike {
  data = new Map<string, unknown>();
  alarmAt: number | null = null;
  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, structuredClone(value));
  }
  async delete(keys: string | string[]): Promise<number> {
    const list = Array.isArray(keys) ? keys : [keys];
    let n = 0;
    for (const k of list) if (this.data.delete(k)) n++;
    return n;
  }
  async list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    for (const [k, v] of this.data.entries()) {
      if (!options?.prefix || k.startsWith(options.prefix)) out.set(k, structuredClone(v) as T);
    }
    return out;
  }
  async setAlarm(scheduledTime: number): Promise<void> {
    this.alarmAt = scheduledTime;
  }
  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }
}

export function makeGuardNamespace() {
  const stores = new Map<string, MemGuardStorage>();
  const objects = new Map<string, TenantGuard>();
  const hints = new Map<string, string | undefined>();
  const getObj = (name: string) => {
    let store = stores.get(name);
    if (!store) { store = new MemGuardStorage(); stores.set(name, store); }
    let obj = objects.get(name);
    if (!obj) { obj = new TenantGuard({ storage: store }); objects.set(name, obj); }
    return obj;
  };
  const ns: GuardNamespaceLike = {
    idFromName: (name: string) => name,
    get: (id: unknown, options?: { locationHint?: string }) => {
      const name = String(id);
      if (options?.locationHint) hints.set(name, options.locationHint);
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          getObj(name).fetch(input instanceof Request ? input : new Request(String(input), init)),
      };
    },
  };
  return {
    ns,
    stores,
    objects,
    hints,
    evictMemory: () => objects.clear(), // simulate DO eviction / cold restart from durable storage
  };
}

test("TenantGuard: enforces device nonces off D1, survives cold restarts, and sweeps on alarm", async () => {
  const g = makeGuardNamespace();
  const w = await makeWorld({ GUARD: g.ns });
  const a = await newTenant(w, "Acme", "alice");
  const b = await newTenant(w, "Bravo", "bob");
  const da = new FakeDevice(w, "acme-pc"), db = new FakeDevice(w, "bravo-pc");
  await da.enrol(await newCode(w, a.tok));
  await db.enrol(await newCode(w, b.tok));

  assert.equal((await da.send("POST", "/v1/device/checkin", {}, { nonce: "nonce-0001" })).status, 200);
  assert.equal((await da.send("POST", "/v1/device/checkin", {}, { nonce: "nonce-0001" })).data.error, "replay");

  // Simulate Durable Object eviction: storage still remembers the spent nonce
  g.evictMemory();
  assert.equal((await da.send("POST", "/v1/device/checkin", {}, { nonce: "nonce-0001" })).data.error, "replay");

  // Another tenant gets its own isolated Durable Object shard
  assert.equal((await db.send("POST", "/v1/device/checkin", {}, { nonce: "nonce-0001" })).status, 200);
  assert.ok(g.stores.has(`tenant:${a.id}`) && g.stores.has(`tenant:${b.id}`));

  // Zero rows were written to D1's `nonces` table
  const d1Nonces = w.db.raw.prepare("SELECT COUNT(*) AS n FROM nonces").get() as { n: number };
  assert.equal(Number(d1Nonces.n), 0);

  // Alarm sweeps expired nonces cleanly
  const storeA = g.stores.get(`tenant:${a.id}`)!;
  assert.ok(storeA.alarmAt !== null && storeA.data.size === 1);
  const guardA = new TenantGuard({ storage: storeA });
  const swept = await guardA.alarm(w.clock.now + 15 * 60_000);
  assert.equal(swept, 1);
  assert.equal(storeA.data.size, 0);
});

test("TenantGuard: rate-limits /v1/enrol per IP and custom shards without writing to D1 rate_limits", async () => {
  const g = makeGuardNamespace();
  const w = await makeWorld({ GUARD: g.ns });

  for (let i = 0; i < 60; i++) {
    const r = await w.api("POST", "/v1/enrol", null, { code: "AAAA-BBBB-CCCC-DDDD" }, { "cf-connecting-ip": "198.51.100.7" });
    assert.notEqual(r.status, 429);
  }
  const blocked = await w.api("POST", "/v1/enrol", null, { code: "AAAA-BBBB-CCCC-DDDD" }, { "cf-connecting-ip": "198.51.100.7" });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.data.error, "rate_limited");
  assert.equal(blocked.headers.get("retry-after"), "60");

  // Different IP is unaffected by the first IP's rate limit
  const otherIp = await w.api("POST", "/v1/enrol", null, { code: "AAAA-BBBB-CCCC-DDDD" }, { "cf-connecting-ip": "198.51.100.8" });
  assert.equal(otherIp.status, 400);

  // Zero rows written to D1's `rate_limits` table
  const d1Rates = w.db.raw.prepare("SELECT COUNT(*) AS n FROM rate_limits").get() as { n: number };
  assert.equal(Number(d1Rates.n), 0);

  // Location hint is forwarded when provided
  await checkRateLimit({ env: w.env, now: w.clock.now, fetchJwks: async () => ({}) }, "tenant:eu1", "k", 5, 60, "weur");
  assert.equal(g.hints.get("tenant:eu1"), "weur");
});
