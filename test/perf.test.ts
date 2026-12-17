// Runtime, database index, single-RTT check-in, ETag, pagination, and state GC verification.
import test from "node:test";
import assert from "node:assert/strict";
import { pruneStaleState } from "../src/maintenance.ts";
import { FakeDevice, ISS, makeDb, makeWorld, newCode, newTenant } from "./helpers.ts";

const DAY = 86_400_000;

test("single-roundtrip check-in + policy (`want_policy: true`) and ETag 304 conditional policy fetch", async () => {
  const w = await makeWorld();
  const t = await newTenant(w, "Fast Fleet", "owner1");
  const d = new FakeDevice(w, "pc-fast-01");
  await d.enrol(await newCode(w, t.tok));

  await w.api("POST", "/v1/policy", t.tok, { settings: { screen: { lock_after_seconds: 240 } } });

  // Single HTTP check-in updates inventory AND delivers newer policy serial 1 in one round-trip
  const ck1 = await d.send("POST", "/v1/device/checkin", {
    os_version: "Obuntu 26.04", policy_serial: 0, want_policy: true, ce_status: "PASS",
  });
  assert.equal(ck1.status, 200);
  assert.equal(ck1.data.policy.serial, 1);

  // Next check-in on serial 1 returns `policy: null` (zero redundant payload)
  const ck2 = await d.send("POST", "/v1/device/checkin", { policy_serial: 1, want_policy: true });
  assert.equal(ck2.status, 200);
  assert.equal(ck2.data.policy, null);

  // Conditional GET /v1/device/policy?have=0 with If-None-Match returns 304 Not Modified
  const h1 = await d.headers("GET", "/v1/device/policy?have=0", "");
  const r1 = await w.call(new Request("https://cloud.example.com/v1/device/policy?have=0", { headers: h1 }));
  assert.equal(r1.status, 200);
  const etag = r1.headers.get("etag")!;
  assert.ok(etag);
  const h2 = await d.headers("GET", "/v1/device/policy?have=0", "");
  const r2 = await w.call(new Request("https://cloud.example.com/v1/device/policy?have=0", {
    headers: { ...h2, "if-none-match": etag },
  }));
  assert.equal(r2.status, 304);
});

test("cursor pagination on /v1/devices and /v1/audit + EXPLAIN QUERY PLAN uses composite & partial indexes", async () => {
  const w = await makeWorld();
  const t = await newTenant(w, "Indexed Fleet", "owner1");
  await w.api("PUT", "/v1/tenant/rings", t.tok, { rings: { early: 0, standard: 24 } });

  for (const [host, ring] of [["pc-a", "early"], ["pc-b", "standard"], ["pc-c", "early"], ["pc-d", "standard"]] as const) {
    const dev = new FakeDevice(w, host);
    await dev.enrol(await newCode(w, t.tok, { ring }));
  }

  const p1 = await w.api("GET", "/v1/devices?limit=2", t.tok);
  assert.deepEqual(p1.data.devices.map((d: any) => d.hostname), ["pc-a", "pc-b"]);
  assert.equal(p1.data.next_cursor, "pc-b");
  const p2 = await w.api("GET", `/v1/devices?limit=2&after=${p1.data.next_cursor}`, t.tok);
  assert.deepEqual(p2.data.devices.map((d: any) => d.hostname), ["pc-c", "pc-d"]);
  assert.equal(p2.data.next_cursor, null);

  const earlyOnly = await w.api("GET", "/v1/devices?ring=early&status=active", t.tok);
  assert.deepEqual(earlyOnly.data.devices.map((d: any) => d.hostname), ["pc-a", "pc-c"]);

  const a1 = await w.api("GET", "/v1/audit?limit=2", t.tok);
  assert.equal(a1.data.events.length, 2);
  assert.ok(typeof a1.data.next_cursor === "number");
  const a2 = await w.api("GET", `/v1/audit?limit=2&before=${a1.data.next_cursor}`, t.tok);
  assert.equal(a2.data.events.length, 2);
  assert.ok(a2.data.events[0].id < a1.data.next_cursor);

  // Verify SQLite query planner uses `devices_tenant_host` (no temp B-tree sort) and `device_actions_pending`
  const devPlan = JSON.stringify(
    w.db.raw.prepare("EXPLAIN QUERY PLAN SELECT * FROM devices WHERE tenant_id=? ORDER BY hostname LIMIT 100").all(t.id),
  );
  assert.match(devPlan, /devices_tenant_host/);
  assert.doesNotMatch(devPlan, /TEMP B-TREE/);

  const actPlan = JSON.stringify(
    w.db.raw.prepare("EXPLAIN QUERY PLAN SELECT id, kind FROM device_actions WHERE device_id=? AND tenant_id=? AND acked_at IS NULL AND state='queued' ORDER BY requested_at LIMIT 10").all("d1", t.id),
  );
  assert.match(actPlan, /device_actions_pending/);
});

test("pruneStaleState sweeps expired sessions, rate limits, old join codes, and stale nonces across shared and dedicated DBs", async () => {
  const dedDb = makeDb();
  const w = await makeWorld({ TENANT_DBS: { DB_DED: dedDb } });
  const shared = await newTenant(w, "Shared Org", "owner1");
  const ded = await newTenant(w, "Dedicated Org", "owner2", { db_binding: "DB_DED" });

  // Seed expired + live rows
  w.db.raw.prepare("INSERT INTO sessions (id_hash, issuer, sub, email, csrf, via, created_at, expires_at, last_seen) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("exp-s", ISS, "u1", "", "c", "oidc", 1, w.clock.now - 1000, 1);
  w.db.raw.prepare("INSERT INTO sessions (id_hash, issuer, sub, email, csrf, via, created_at, expires_at, last_seen) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("live-s", ISS, "u2", "", "c", "oidc", w.clock.now, w.clock.now + 3_600_000, w.clock.now);
  w.db.raw.prepare("INSERT INTO rate_limits (k, win, n, at) VALUES ('old', 1, 5, ?)").run(w.clock.now - 2 * DAY);
  w.db.raw.prepare("INSERT INTO join_codes (code_hash, tenant_id, created_by, created_at, expires_at) VALUES ('old-jc', ?, 'a', 1, ?)")
    .run(shared.id, w.clock.now - 8 * DAY);
  w.db.raw.prepare("INSERT INTO nonces (device_id, nonce, ts) VALUES ('d1', 'n1', ?)").run(w.clock.now - 20 * 60_000);
  dedDb.raw.prepare("INSERT INTO nonces (device_id, nonce, ts) VALUES ('d2', 'n2', ?)").run(w.clock.now - 20 * 60_000);
  void ded;

  const res = await pruneStaleState({ env: w.env, now: w.clock.now, fetchJwks: async () => ({}) });
  assert.equal(res.sessions, 1);
  assert.equal(res.rate_limits, 1);
  assert.equal(res.join_codes, 1);
  assert.equal(res.nonces, 2);
  assert.equal(Number((w.db.raw.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n), 1);
});
