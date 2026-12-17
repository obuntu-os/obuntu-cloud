// SCIM 2.0 (RFC 7643 / 7644) group and console-administrator provisioning:
// hashed per-tenant bearer tokens, policy group sync, role-mapped group reconciliation,
// immediate session termination on deprovisioning, and last-owner protection.
import test from "node:test";
import assert from "node:assert/strict";
import { handleWeb, type WebCtx, type WebEnv } from "../src/web.ts";
import { FakeDevice, ISS, makeWorld, newCode, newTenant } from "./helpers.ts";

test("SCIM 2.0 tokens: owner-only, hashed at rest, authenticates /scim/v2 discovery, and revokes cleanly", async () => {
  const w = await makeWorld();
  const t = await newTenant(w, "SCIM Org", "owner1");
  await w.api("POST", "/v1/admins", t.tok, { email: "adm@example.com", role: "admin" });
  const admTok = await w.admin("adm");

  assert.equal((await w.api("POST", "/v1/scim/tokens", admTok, { label: "Okta" })).data.error, "owner_only");
  const created = await w.api("POST", "/v1/scim/tokens", t.tok, { label: "Entra ID", ttl_days: 90 });
  assert.equal(created.status, 201);
  const scimTok = created.data.token as string;
  assert.match(scimTok, /^scim_[0-9a-f]{48}$/);

  // Raw SCIM token is never stored in SQLite or returned by GET /v1/scim/tokens
  const rawDb = JSON.stringify(w.db.raw.prepare("SELECT * FROM scim_tokens").all());
  assert.ok(!rawDb.includes(scimTok));
  const listed = await w.api("GET", "/v1/scim/tokens", t.tok);
  assert.equal(listed.data.tokens.length, 1);
  assert.equal("token" in listed.data.tokens[0], false);

  // Unauthenticated / wrong token refused; valid token gets RFC 7643 ServiceProviderConfig
  assert.equal((await w.call(new Request("https://cloud.example.com/scim/v2/ServiceProviderConfig"))).status, 401);
  const spc = await w.call(new Request("https://cloud.example.com/scim/v2/ServiceProviderConfig", {
    headers: { authorization: `Bearer ${scimTok}` },
  }));
  assert.equal(spc.status, 200);
  assert.match(spc.headers.get("content-type") ?? "", /application\/scim\+json/);
  assert.equal((await spc.json<any>()).patch.supported, true);

  // Revoking the token immediately blocks SCIM access
  assert.equal((await w.api("DELETE", `/v1/scim/tokens/${created.data.id}`, t.tok)).status, 200);
  assert.equal((await w.call(new Request("https://cloud.example.com/scim/v2/Users", {
    headers: { authorization: `Bearer ${scimTok}` },
  }))).status, 401);
});

test("SCIM 2.0 Users & Groups: syncs policy groups, reconciles admin roles, revokes browser sessions on deprovision, and guards last owner", async () => {
  const ORIGIN = "https://cloud.example.com";
  const w = await makeWorld({ PUBLIC_URL: ORIGIN });
  const t = await newTenant(w, "Directory Sync Ltd", "owner1");
  const scimTok = (await w.api("POST", "/v1/scim/tokens", t.tok, { label: "IdP Sync" })).data.token as string;

  const scim = async (method: string, path: string, body?: unknown) => {
    const r = await handleWeb(new Request(ORIGIN + path, {
      method,
      headers: {
        authorization: `Bearer ${scimTok}`,
        ...(body !== undefined ? { "content-type": "application/scim+json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), w.env as WebEnv, { now: w.clock.now, fetchJwks: async () => w.idp.jwks } as Partial<WebCtx>);
    const text = await r.text();
    return { status: r.status, data: text ? JSON.parse(text) : null };
  };

  // 1. Sync a device policy target group (`Finance Laptops` -> `finance-laptops`) before any computer joins
  const finGrp = await scim("POST", "/scim/v2/Groups", { displayName: "Finance Laptops", externalId: "ext-fin" });
  assert.equal(finGrp.status, 201);
  let groups = (await w.api("GET", "/v1/groups", t.tok)).data.groups as any[];
  assert.ok(groups.some((g) => g.name === "finance-laptops" && g.source === "scim"));

  // Once a PC enrols into `finance-laptops`, `source` merges to `both`
  const dev = new FakeDevice(w, "fin-pc-01");
  await dev.enrol(await newCode(w, t.tok, { groups: ["finance-laptops"] }));
  groups = (await w.api("GET", "/v1/groups", t.tok)).data.groups as any[];
  const merged = groups.find((g) => g.name === "finance-laptops");
  assert.equal(merged.source, "both");
  assert.deepEqual(merged.devices, ["fin-pc-01"]);

  // 2. Provision SCIM user `sam` and add to `Obuntu Console Admins` -> automatically gets `admin` seat
  const uSam = await scim("POST", "/scim/v2/Users", {
    userName: "sam@example.com",
    displayName: "Sam Ops",
    externalId: "ext-sam",
    active: true,
    emails: [{ value: "sam@example.com", primary: true }],
  });
  assert.equal(uSam.status, 201);
  const samId = uSam.data.id as string;

  const admGrp = await scim("POST", "/scim/v2/Groups", {
    displayName: "Obuntu Console Admins",
    members: [{ value: samId }],
  });
  assert.equal(admGrp.status, 201);
  const admGrpId = admGrp.data.id as string;

  // Sam can now sign in and publish policy as `admin`
  const samJwt = await w.admin("sam");
  assert.equal((await w.api("POST", "/v1/policy", samJwt, { settings: { firewall: { enabled: true } } })).status, 201);

  // Move Sam from `Obuntu Console Admins` to `Obuntu Console Auditors` via SCIM PATCH -> immediately demoted to read-only `auditor`
  const audGrp = await scim("POST", "/scim/v2/Groups", { displayName: "Obuntu Console Auditors" });
  await scim("PATCH", `/scim/v2/Groups/${audGrp.data.id}`, {
    Operations: [{ op: "add", path: "members", value: [{ value: samId }] }],
  });
  await scim("PATCH", `/scim/v2/Groups/${admGrpId}`, {
    Operations: [{ op: "remove", path: `members[value eq "${samId}"]` }],
  });
  assert.equal((await w.api("POST", "/v1/join-codes", samJwt, {})).data.error, "read_only");

  // Seed an active browser session for Sam, then deprovision Sam via Entra-style SCIM PATCH `active: false`
  w.db.raw.prepare(
    "INSERT INTO sessions (id_hash, issuer, sub, email, csrf, via, created_at, expires_at, last_seen) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run("sam-sess-hash", ISS, "sam", "sam@example.com", "csrf1", "oidc", w.clock.now, w.clock.now + 3_600_000, w.clock.now);

  const deprov = await scim("PATCH", `/scim/v2/Users/${samId}`, {
    Operations: [{ op: "Replace", path: "active", value: false }],
  });
  assert.equal(deprov.status, 200);
  assert.equal(deprov.data.active, false);
  assert.equal((await w.api("GET", "/v1/devices", samJwt)).data.error, "not_an_admin");
  const remainingSess = w.db.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE sub='sam'").get() as { n: number };
  assert.equal(Number(remainingSess.n), 0, "browser sessions terminated immediately on SCIM deprovisioning");

  // 3. Last-owner guard: SCIM cannot deprovision the organisation's sole owner
  const uOwner = await scim("POST", "/scim/v2/Users", {
    userName: "owner1@example.com",
    active: true,
    emails: [{ value: "owner1@example.com", primary: true }],
  });
  const ownGrp = await scim("POST", "/scim/v2/Groups", {
    displayName: "Obuntu Console Owners",
    members: [{ value: uOwner.data.id }],
  });
  assert.equal(ownGrp.status, 201);
  const blockLastOwner = await scim("PATCH", `/scim/v2/Users/${uOwner.data.id}`, {
    Operations: [{ op: "Replace", path: "active", value: false }],
  });
  assert.equal(blockLastOwner.status, 409);
});
