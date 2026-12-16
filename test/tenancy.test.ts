// Per-tenant D1 database hard isolation (`db_binding`) and jurisdiction / data-residency routing.
import test from "node:test";
import assert from "node:assert/strict";
import { renewExpiring } from "../src/policy.ts";
import type { GuardNamespaceLike } from "../src/types.ts";
import { FakeDevice, makeDb, makeGuardNamespace, makeWorld, newCode, newTenant } from "./helpers.ts";

test("dedicated D1 database per tenant: devices, policies, actions, nonces and audit stay out of the shared DB", async () => {
  const euDb = makeDb();
  const w = await makeWorld({ TENANT_DBS: { DB_EU_ACME: euDb } });

  // Dedicated EU tenant + shared global tenant in the same deployment
  const eu = await newTenant(w, "Acme EU", "alice", { jurisdiction: "eu", db_binding: "DB_EU_ACME" });
  const shared = await newTenant(w, "Bravo Global", "bob");

  const infoEu = await w.api("GET", "/v1/tenant", eu.tok);
  assert.equal(infoEu.data.jurisdiction, "eu");
  assert.equal(infoEu.data.isolation, "dedicated");
  assert.equal(infoEu.data.db_binding, "DB_EU_ACME");
  assert.equal(infoEu.data.location_hint, "weur");

  const infoShared = await w.api("GET", "/v1/tenant", shared.tok);
  assert.equal(infoShared.data.jurisdiction, "global");
  assert.equal(infoShared.data.isolation, "shared");

  // Enrol, publish policy, check in, queue action, export compliance on the dedicated tenant
  const dEu = new FakeDevice(w, "eu-laptop-01");
  assert.equal((await dEu.enrol(await newCode(w, eu.tok, { groups: ["finance"] }))).status, 201);
  assert.equal((await w.api("POST", "/v1/policy", eu.tok, { ttl_days: 5, settings: { firewall: { enabled: true } } })).status, 201);
  const pol = await dEu.send("GET", "/v1/device/policy?have=0");
  assert.equal(pol.status, 200);
  assert.equal(pol.data.serial, 1);

  const act = await w.api("POST", `/v1/devices/${dEu.id}/actions`, eu.tok, { kind: "lock" });
  assert.equal(act.status, 201);
  const ck = await dEu.send("POST", "/v1/device/checkin", {
    os_version: "Obuntu 26.04", ce_status: "PASS", security_updates_pending: 0, policy_serial: 1,
    checks: [{ id: "CE-04", pass: true }],
  });
  assert.equal(ck.status, 200);
  assert.equal(ck.data.actions.length, 1);

  const rep = await w.api("GET", "/v1/compliance", eu.tok);
  assert.equal(rep.status, 200);
  assert.equal(rep.data.devices.length, 1);
  assert.equal(rep.data.devices[0].hostname, "eu-laptop-01");

  // Scheduled renewal also renews into the dedicated DB
  const renewed = await renewExpiring({ env: w.env, now: w.clock.now, fetchJwks: async () => ({}) });
  assert.equal(renewed, 1);

  // Verify ZERO rows for `eu.id` exist in the shared DB's data-plane tables
  for (const tbl of ["devices", "policies", "device_actions", "audit"]) {
    const n = (w.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${tbl} WHERE tenant_id=?`).get(eu.id) as { n: number }).n;
    assert.equal(Number(n), 0, `shared DB table ${tbl} must have 0 rows for dedicated tenant`);
  }
  assert.equal(Number((w.db.raw.prepare("SELECT COUNT(*) AS n FROM nonces").get() as { n: number }).n), 0);

  // And all rows DO exist in `euDb`, while wrapped signing key stays null in `euDb`
  assert.equal(Number((euDb.raw.prepare("SELECT COUNT(*) AS n FROM devices WHERE tenant_id=?").get(eu.id) as { n: number }).n), 1);
  assert.equal(Number((euDb.raw.prepare("SELECT COUNT(*) AS n FROM policies WHERE tenant_id=?").get(eu.id) as { n: number }).n), 2);
  assert.equal(Number((euDb.raw.prepare("SELECT COUNT(*) AS n FROM audit WHERE tenant_id=?").get(eu.id) as { n: number }).n) >= 3, true);
  const stub = euDb.raw.prepare("SELECT signing_priv FROM tenants WHERE id=?").get(eu.id) as { signing_priv: string | null };
  assert.equal(stub.signing_priv, null, "wrapped private signing key never duplicated into dedicated data-plane DB");
});

test("jurisdiction routing to Durable Object sub-namespace + PATCH /v1/tenant validation and owner guard", async () => {
  const baseGuard = makeGuardNamespace();
  const seenJurisdictions: string[] = [];
  const guardWithJurisdiction: GuardNamespaceLike = {
    ...baseGuard.ns,
    jurisdiction: (j: "eu" | "fedramp") => {
      seenJurisdictions.push(j);
      return baseGuard.ns;
    },
  };
  const dedicatedDb = makeDb();
  const w = await makeWorld({ GUARD: guardWithJurisdiction, TENANT_DBS: { DB_DEDICATED: dedicatedDb } });
  const t = await newTenant(w, "Euro Corp", "owner1", { jurisdiction: "eu" });

  // Invalid bindings (including attempts to reference non-DB secrets) are refused
  const ownerTok = t.tok;
  assert.equal((await w.api("POST", "/v1/tenants", ownerTok, { name: "Bad1", db_binding: "MASTER_KEY" })).status, 400);
  assert.equal((await w.api("POST", "/v1/tenants", ownerTok, { name: "Bad2", db_binding: "DB_MISSING" })).data.error, "unknown_db_binding");
  assert.equal((await w.api("POST", "/v1/tenants", ownerTok, { name: "Bad3", jurisdiction: "mars" })).status, 400);

  // Non-owner cannot PATCH /v1/tenant
  await w.api("POST", "/v1/admins", ownerTok, { email: "adm@example.com", role: "admin" });
  const admTok = await w.admin("adm");
  assert.equal((await w.api("PATCH", "/v1/tenant", admTok, { jurisdiction: "uk" }, { "x-obuntu-tenant": t.id })).data.error, "owner_only");

  // Owner can attach dedicated DB while tenant is empty, then device check-in routes through DO EU jurisdiction
  assert.equal((await w.api("PATCH", "/v1/tenant", ownerTok, { db_binding: "DB_DEDICATED" }, { "x-obuntu-tenant": t.id })).status, 200);
  const dev = new FakeDevice(w, "eu-pc");
  await dev.enrol(await newCode(w, ownerTok, {}, t.id));
  assert.equal((await dev.send("POST", "/v1/device/checkin", {})).status, 200);
  assert.deepEqual(seenJurisdictions, ["eu"]);
  assert.equal(baseGuard.hints.get(`tenant:${t.id}`), "weur");

  // Once devices exist, switching db_binding is refused with 409 while jurisdiction updates remain allowed
  assert.equal((await w.api("PATCH", "/v1/tenant", ownerTok, { db_binding: null }, { "x-obuntu-tenant": t.id })).data.error, "tenant_not_empty");
  const jurUpd = await w.api("PATCH", "/v1/tenant", ownerTok, { jurisdiction: "fedramp" }, { "x-obuntu-tenant": t.id });
  assert.equal(jurUpd.status, 200);
  assert.equal(jurUpd.data.jurisdiction, "fedramp");
});
