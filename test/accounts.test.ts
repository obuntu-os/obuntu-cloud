import test from "node:test";
import assert from "node:assert/strict";
import { handleWeb, type WebCtx, type WebEnv } from "../src/web.ts";
import { b64, ed25519Generate, ed25519Sign, normaliseCode, utf8 } from "../src/crypto.ts";
import { hashPassword, verifyPassword } from "../src/accounts.ts";
import { makeWorld } from "./helpers.ts";

const ORIGIN = "https://cloud.obuntu.dev";

test("PBKDF2 password hashing: verifies right password, rejects wrong and short passwords", async () => {
  await assert.rejects(() => hashPassword("short"), /10 and 256/);
  const h = await hashPassword("correct-horse-battery-staple");
  assert.match(h, /^pbkdf2_sha256\$100000\$/);
  assert.equal(await verifyPassword("correct-horse-battery-staple", h), true);
  assert.equal(await verifyPassword("wrong-password-1234", h), false);
});

test("SaaS company signup, password sign-in, team invite link, and seat-limit enforcement", async () => {
  const w = await makeWorld({ PUBLIC_URL: ORIGIN, ALLOW_SIGNUP: "1", SAAS_MODE: "1" } as Partial<WebEnv>);
  const web = (req: Request) => handleWeb(req, w.env as WebEnv, { now: w.clock.now } as Partial<WebCtx>);

  const post = (path: string, body: unknown, cookie?: string, csrf?: string) => web(new Request(ORIGIN + path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(csrf ? { "x-csrf-token": csrf } : {}) },
    body: JSON.stringify(body),
  }));

  // 1. Company signup creates account + tenant + owner session
  const su = await post("/console/auth/signup", { company: "Acme Security Ltd", email: "owner@acme.example", password: "super-secure-password-1", jurisdiction: "uk" });
  assert.equal(su.status, 201);
  const ownerCookie = su.headers.getSetCookie()[0].split(";")[0];
  const suData = await su.json() as { csrf: string; tenant_id: string; name: string };
  assert.equal(suData.name, "Acme Security Ltd");

  // Duplicate email rejected
  assert.equal((await post("/console/auth/signup", { company: "Other", email: "owner@acme.example", password: "super-secure-password-2" })).status, 409);

  // 2. Password sign-in works
  const li = await post("/console/auth/password", { email: "owner@acme.example", password: "super-secure-password-1" });
  assert.equal(li.status, 200);
  assert.equal((await post("/console/auth/password", { email: "owner@acme.example", password: "wrong-password-1" })).status, 401);

  // 3. Owner creates a one-time invite link; teammate accepts and joins as admin
  const invRes = await post("/v1/invites", { email: "teammate@acme.example", role: "admin" }, ownerCookie, suData.csrf);
  assert.equal(invRes.status, 201);
  const inv = await invRes.json() as { id: string; token: string };
  const acc = await post("/console/auth/accept-invite", { token: inv.token, password: "teammate-secure-password-1" });
  assert.equal(acc.status, 200);
  const mateCookie = acc.headers.getSetCookie()[0].split(";")[0];
  const mateSess = await (await web(new Request(ORIGIN + "/console/api/session", { headers: { cookie: mateCookie } }))).json() as any;
  assert.equal(mateSess.memberships[0].role, "admin");
  assert.equal(mateSess.server.saas_mode, true);
  // One-time invite cannot be reused
  assert.equal((await post("/console/auth/accept-invite", { token: inv.token, password: "teammate-secure-password-1" })).status, 400);

  // 4. SaaS plan & seat-limit enforcement (set seat_limit = 1 to test 402 quickly)
  await w.db.prepare("UPDATE tenants SET seat_limit=1 WHERE id=?").bind(suData.tenant_id).run();
  const enrolOne = async (hostname: string) => {
    const jc = await post("/v1/join-codes", { ring: "standard" }, ownerCookie, suData.csrf);
    const { code } = await jc.json() as { code: string };
    const kp = await ed25519Generate();
    const pubB64 = b64(kp.pub);
    const proof = b64(await ed25519Sign(kp.pkcs8, utf8(`obuntu-enrol\n${normaliseCode(code)}\n${pubB64}\n${hostname}`)));
    return post("/v1/enrol", { code, hostname, device_pubkey: pubB64, proof });
  };
  assert.equal((await enrolOne("pc-01")).status, 201);
  assert.equal((await enrolOne("pc-02")).status, 402, "seat limit enforced in SaaS mode");

  // Upgrade to team plan -> seat limit raised -> pc-02 enrols cleanly
  const upg = await web(new Request(ORIGIN + "/v1/tenant/plan", {
    method: "PATCH",
    headers: { "content-type": "application/json", origin: ORIGIN, cookie: ownerCookie, "x-csrf-token": suData.csrf },
    body: JSON.stringify({ plan: "team" }),
  }));
  assert.equal(upg.status, 200);
  const planData = await upg.json() as { plan: string; seat_limit: number };
  assert.equal(planData.plan, "team");
  assert.equal(planData.seat_limit, 250);
  assert.equal((await enrolOne("pc-02")).status, 201);
});
