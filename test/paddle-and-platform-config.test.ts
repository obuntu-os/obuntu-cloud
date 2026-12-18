import test from "node:test";
import assert from "node:assert/strict";
import { verifyPaddleSignature } from "../src/billing.ts";
import { handleWeb, type WebCtx, type WebEnv } from "../src/web.ts";
import { hex, utf8 } from "../src/crypto.ts";
import { makeWorld } from "./helpers.ts";

const ORIGIN = "https://cloud.obuntu.dev";

async function signPaddle(body: string, secret: string, tsSec: number) {
  const key = await crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const h1 = hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(`${tsSec}:${body}`))));
  return `ts=${tsSec};h1=${h1}`;
}

test("Paddle webhook signature verification: accepts valid HMAC, rejects tampered and expired", async () => {
  const now = 1_750_000_000_000;
  const ts = Math.floor(now / 1000);
  const body = JSON.stringify({ event_type: "subscription.activated" });
  const secret = "pdl_ntfset_test_secret_12345";
  const sig = await signPaddle(body, secret, ts);
  assert.equal(await verifyPaddleSignature(body, sig, secret, now), true);
  assert.equal(await verifyPaddleSignature(body + " ", sig, secret, now), false);
  assert.equal(await verifyPaddleSignature(body, await signPaddle(body, secret, ts - 600), secret, now), false);
});

test("Encrypted cloud-UI billing config (PUT/GET /v1/platform/billing-config) activates Paddle webhook live", async () => {
  const w = await makeWorld();
  const env: WebEnv = { ...w.env, PUBLIC_URL: ORIGIN, ALLOW_SIGNUP: "1", SAAS_MODE: "1" };
  const now = 1_750_000_000_000;
  const ts = Math.floor(now / 1000);
  const over: Partial<WebCtx> = { now };
  const web = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    handleWeb(new Request(ORIGIN + path, {
      method,
      headers: { origin: ORIGIN, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }), env, over);

  // First signup bootstraps super-admin
  const signup = await web("POST", "/console/auth/signup", {
    company: "Billing Test Co",
    email: "founder@billingtest.example",
    password: "SuperSecurePassword123!",
  });
  assert.equal(signup.status, 201);
  const cookie = (signup.headers.get("set-cookie") || "").split(";")[0];
  const csrf = (await signup.json() as { csrf: string }).csrf;
  const sess = await (await web("GET", "/console/api/session", undefined, { cookie })).json() as any;
  assert.equal(sess.actor.platform_admin, true);
  const tenantId = sess.memberships[0].tenant_id;

  // Save encrypted Paddle config via Platform Admin API
  const whSecret = "pdl_ntfset_live_encrypted_secret";
  const putRes = await web("PUT", "/v1/platform/billing-config", {
    active_provider: "paddle",
    free_device_allowance: 10,
    paddle_api_key: "pdl_apikey_secret_999",
    paddle_webhook_secret: whSecret,
    paddle_price_pro: "pri_pro_123",
    paddle_price_enterprise: "pri_ent_456",
  }, { cookie, "x-csrf-token": csrf, "x-obuntu-tenant": tenantId });
  assert.equal(putRes.status, 200);
  const cfg = await putRes.json() as any;
  assert.equal(cfg.active_provider, "paddle");
  assert.equal(cfg.free_device_allowance, 10);
  assert.equal(cfg.providers.paddle.configured, true);
  assert.equal(cfg.providers.paddle.has_webhook, true);
  assert.equal(cfg.providers.paddle.price_pro, "pri_pro_123");
  assert.equal(JSON.stringify(cfg).includes("pdl_apikey_secret_999"), false);
  assert.equal(JSON.stringify(cfg).includes(whSecret), false);

  // Trigger Paddle webhook using the encrypted D1 secret
  const payload = JSON.stringify({
    event_type: "subscription.activated",
    data: { custom_data: { tenant_id: tenantId, plan: "enterprise" } },
  });
  const sig = await signPaddle(payload, whSecret, ts);
  const whRes = await web("POST", "/v1/billing/paddle-webhook", payload, { "paddle-signature": sig });
  assert.equal(whRes.status, 200);

  const planRes = await (await web("GET", "/v1/tenant/plan", undefined, { cookie, "x-obuntu-tenant": tenantId })).json() as any;
  assert.equal(planRes.plan, "enterprise");
});
