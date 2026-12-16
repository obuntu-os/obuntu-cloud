// Health-gated automatic ring promotion: holds rollout to later update rings until earlier canary
// rings apply the policy serial and report healthy checks, with pause / resume / promote_now controls.
import test from "node:test";
import assert from "node:assert/strict";
import { checkHeldRollouts } from "../src/rollout.ts";
import { FakeDevice, makeWorld, newCode, newTenant } from "./helpers.ts";

const HOUR = 3_600_000;

test("health-gated ring promotion: waits for canary soak, holds on canary FAIL, auto-promotes on PASS, and emits held alert once", async () => {
  const w = await makeWorld();
  const t = await newTenant(w, "Canary Org", "owner1");

  const setRes = await w.api("PUT", "/v1/tenant/rings", t.tok, {
    rings: { early: 0, standard: 24, late: 72 },
    gate: { enabled: true, min_pass_ratio: 1, min_soaked: 1, max_stale_hours: 48 },
  });
  assert.equal(setRes.status, 200);
  assert.equal(setRes.data.ring_gate.enabled, true);

  const early = new FakeDevice(w, "canary-01");
  const std = new FakeDevice(w, "std-01");
  const late = new FakeDevice(w, "late-01");
  await early.enrol(await newCode(w, t.tok, { ring: "early" }));
  await std.enrol(await newCode(w, t.tok, { ring: "standard" }));
  await late.enrol(await newCode(w, t.tok, { ring: "late" }));

  const pub = await w.api("POST", "/v1/policy", t.tok, { settings: { screen: { lock_after_seconds: 180 } } });
  const serial = pub.data.serial as number;

  // At t=0: `early` gets serial 1 right away; `standard` and `late` wait for their time delays
  assert.equal((await early.send("GET", "/v1/device/policy?have=0")).status, 200);
  assert.equal((await std.send("GET", "/v1/device/policy?have=0")).status, 204);

  const freshTok = () => w.idp.token({ sub: "owner1", email: "owner1@example.com", email_verified: true }, { exp: Math.floor(w.clock.now / 1000) + 3600 });

  // At t=25h: `standard` delay has passed, BUT `early` has not checked in on serial 1 yet -> waiting_soak
  w.clock.now += 25 * HOUR;
  assert.equal((await std.send("GET", "/v1/device/policy?have=0")).status, 204);
  let rep = (await w.api("GET", `/v1/policy/${serial}/rollout`, await freshTok())).data;
  assert.equal(rep.rings.find((r: any) => r.ring === "standard").status, "waiting_soak");

  // `early` checks in on serial 1 with `ce_status: "FAIL"` -> `standard` is HELD (`held_unhealthy`)!
  await early.send("POST", "/v1/device/checkin", { policy_serial: serial, policy_stale: false, ce_status: "FAIL" });
  assert.equal((await std.send("GET", "/v1/device/policy?have=0")).status, 204);
  rep = (await w.api("GET", `/v1/policy/${serial}/rollout`, await freshTok())).data;
  assert.equal(rep.rings.find((r: any) => r.ring === "standard").status, "held_unhealthy");

  // Cron emits `policy.rollout.held` audit / SIEM alert once (idempotent on subsequent runs)
  const ctx = { env: w.env, now: w.clock.now, fetchJwks: async () => ({}) };
  assert.equal(await checkHeldRollouts(ctx), 1);
  assert.equal(await checkHeldRollouts(ctx), 0);

  // `early` recovers and checks in with `ce_status: "PASS"` -> `standard` unlocks automatically!
  await early.send("POST", "/v1/device/checkin", { policy_serial: serial, policy_stale: false, ce_status: "PASS" });
  const stdGot = await std.send("GET", "/v1/device/policy?have=0");
  assert.equal(stdGot.status, 200);
  assert.equal(stdGot.data.serial, serial);
  // `late` (72h) is still waiting for its 72h delay
  assert.equal((await late.send("GET", "/v1/device/policy?have=0")).status, 204);

  // Advance past 72h and let `standard` report healthy -> `late` unlocks automatically too!
  w.clock.now += 50 * HOUR;
  await early.send("POST", "/v1/device/checkin", { policy_serial: serial, policy_stale: false, ce_status: "PASS" });
  await std.send("POST", "/v1/device/checkin", { policy_serial: serial, policy_stale: false, ce_status: "PASS" });
  assert.equal((await late.send("GET", "/v1/device/policy?have=0")).status, 200);
});

test("rollout operator overrides: pause halts all rings, promote_now bypasses delay and gate, resume restores auto", async () => {
  const w = await makeWorld();
  const t = await newTenant(w, "Override Org", "owner1");
  await w.api("PUT", "/v1/tenant/rings", t.tok, {
    rings: { early: 0, standard: 24, late: 72 },
    gate: { enabled: true, min_pass_ratio: 0.9, min_soaked: 1 },
  });

  const early = new FakeDevice(w, "early-pc");
  const late = new FakeDevice(w, "late-pc");
  await early.enrol(await newCode(w, t.tok, { ring: "early" }));
  await late.enrol(await newCode(w, t.tok, { ring: "late" }));

  const pub = await w.api("POST", "/v1/policy", t.tok, { settings: { firewall: { enabled: true } } });
  const serial = pub.data.serial as number;

  // Pause halts delivery even to the 0-hour canary ring
  const paused = await w.api("POST", `/v1/policy/${serial}/rollout`, t.tok, { action: "pause" });
  assert.equal(paused.status, 200);
  assert.equal(paused.data.rollout_state, "paused");
  assert.equal((await early.send("GET", "/v1/device/policy?have=0")).status, 204);

  // Resume restores automatic rollout (`early` gets it, `late` still waits)
  const resumed = await w.api("POST", `/v1/policy/${serial}/rollout`, t.tok, { action: "resume" });
  assert.equal(resumed.data.rollout_state, "auto");
  assert.equal((await early.send("GET", "/v1/device/policy?have=0")).status, 200);
  assert.equal((await late.send("GET", "/v1/device/policy?have=0")).status, 204);

  // Promote now immediately unlocks `late` without waiting 72h
  const promoted = await w.api("POST", `/v1/policy/${serial}/rollout`, t.tok, { action: "promote_now" });
  assert.equal(promoted.data.rollout_state, "promoted");
  assert.equal((await late.send("GET", "/v1/device/policy?have=0")).status, 200);
});
