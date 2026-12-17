import test from "node:test";
import assert from "node:assert/strict";
import { handleWeb, type WebCtx, type WebEnv } from "../src/web.ts";
import { pqDecrypt, pqEncrypt, pqKemKeygen, pqSign, pqSigningKeygen, pqVerify } from "../src/pq.ts";
import { unb64, utf8 } from "../src/crypto.ts";
import { makeWorld } from "./helpers.ts";

const ORIGIN = "https://cloud.obuntu.dev";

test("Pure Post-Quantum ML-KEM-768 + AES-256-GCM encryption and ML-DSA-65 signatures", async () => {
  const kem = pqKemKeygen();
  const plain = utf8("zero-trust post-quantum enterprise backup payload");
  const env = await pqEncrypt(kem.pubB64, plain);
  assert.equal(env.alg, "ML-KEM-768+AES-256-GCM");
  const dec = await pqDecrypt(kem.secretBytes, env);
  assert.equal(new TextDecoder().decode(dec), "zero-trust post-quantum enterprise backup payload");

  const dsa = pqSigningKeygen();
  const sig = pqSign(dsa.privBytes, plain);
  assert.equal(pqVerify(dsa.pubB64, sig, plain), true);
  assert.equal(pqVerify(dsa.pubB64, sig, utf8("tampered")), false);
});

test("First-user Super-Admin bootstrap, consent-gated support access, PQ backup, and GDPR erasure", async () => {
  const w = await makeWorld({ PUBLIC_URL: ORIGIN, ALLOW_SIGNUP: "1", SAAS_MODE: "1" } as Partial<WebEnv>);
  const web = (req: Request) => handleWeb(req, w.env as WebEnv, { now: w.clock.now } as Partial<WebCtx>);
  const call = (method: string, path: string, body?: unknown, cookie?: string, csrf?: string) => web(new Request(ORIGIN + path, {
    method,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...(csrf ? { "x-csrf-token": csrf } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));

  // 1. First user becomes Platform Super-Admin automatically
  const first = await call("POST", "/console/auth/signup", { company: "Root Org", email: "founder@obuntu.dev", password: "founder-super-password-1" });
  assert.equal(first.status, 201);
  const rootCookie = first.headers.getSetCookie()[0].split(";")[0];
  const rootSess = await (await call("GET", "/console/api/session", undefined, rootCookie)).json() as any;
  assert.equal(rootSess.actor.platform_admin, true, "first user is automatically Platform Super-Admin");

  // 2. Second user is NOT Platform Super-Admin
  const second = await call("POST", "/console/auth/signup", { company: "Customer Ltd", email: "admin@customer.example", password: "customer-super-password-1" });
  assert.equal(second.status, 201);
  const custCookie = second.headers.getSetCookie()[0].split(";")[0];
  const custData = await second.json() as { csrf: string; tenant_id: string };
  const custSess = await (await call("GET", "/console/api/session", undefined, custCookie)).json() as any;
  assert.equal(custSess.actor.platform_admin, false);

  // 3. Zero-trust support access: Platform Super-Admin is blocked until customer grants consent
  assert.equal((await call("GET", `/v1/platform/tenants/${custData.tenant_id}/support`, undefined, rootCookie)).status, 403);
  assert.equal((await call("POST", "/v1/tenant/support-grant", { hours: 12 }, custCookie, custData.csrf)).status, 200);
  const sup = await call("GET", `/v1/platform/tenants/${custData.tenant_id}/support`, undefined, rootCookie);
  assert.equal(sup.status, 200);
  assert.equal((await call("DELETE", "/v1/tenant/support-grant", undefined, custCookie, custData.csrf)).status, 200);
  assert.equal((await call("GET", `/v1/platform/tenants/${custData.tenant_id}/support`, undefined, rootCookie)).status, 403);

  // 4. Pure Post-Quantum encrypted & signed backup round-trip
  const bkpRes = await call("POST", "/v1/tenant/backup", {}, custCookie, custData.csrf);
  assert.equal(bkpRes.status, 201);
  const bkp = await bkpRes.json() as any;
  assert.equal(bkp.encryption_alg, "ML-KEM-768+AES-256-GCM");
  assert.equal(bkp.signature_alg, "ML-DSA-65");
  assert.equal(pqVerify(bkp.pq_public_key, bkp.pq_signature, utf8(JSON.stringify(bkp.envelope))), true);
  const plainBackup = JSON.parse(new TextDecoder().decode(await pqDecrypt(unb64(bkp.one_time_recovery_secret), bkp.envelope)));
  assert.equal(plainBackup.tenant.name, "Customer Ltd");

  // 5. GDPR Art. 17 Right to Erasure with crypto-shredding
  assert.equal((await call("DELETE", "/v1/tenant/gdpr/erase", { confirm: "Wrong Name" }, custCookie, custData.csrf)).status, 400);
  const erased = await call("DELETE", "/v1/tenant/gdpr/erase", { confirm: "Customer Ltd" }, custCookie, custData.csrf);
  assert.equal(erased.status, 200);
  assert.equal((await erased.json() as any).crypto_shredded, true);
  const gone = await w.db.prepare("SELECT id FROM tenants WHERE id=?").bind(custData.tenant_id).first();
  assert.equal(gone, null);
});
