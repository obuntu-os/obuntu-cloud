import test from "node:test";
import assert from "node:assert/strict";
import { hex, utf8 } from "../src/crypto.ts";
import { createCheckoutSession, handleStripeWebhook, verifyStripeSignature } from "../src/billing.ts";
import { makeWorld, newTenant } from "./helpers.ts";

async function signStripe(payload: string, secret: string, tsSec: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(`${tsSec}.${payload}`))));
  return `t=${tsSec},v1=${sig}`;
}

test("Stripe webhook signature verification: accepts valid HMAC, rejects tampered and expired", async () => {
  const secret = "whsec_test_1234567890";
  const body = JSON.stringify({ type: "checkout.session.completed", data: { object: {} } });
  const now = 1_700_000_000_000;
  const good = await signStripe(body, secret, Math.floor(now / 1000));
  assert.equal(await verifyStripeSignature(body, good, secret, now), true);
  assert.equal(await verifyStripeSignature(body + " ", good, secret, now), false);
  const old = await signStripe(body, secret, Math.floor(now / 1000) - 600);
  assert.equal(await verifyStripeSignature(body, old, secret, now), false);
});

test("Stripe checkout creation and webhook plan lifecycle (upgrade -> downgrade on cancel)", async () => {
  const secret = "whsec_test_secret";
  const w = await makeWorld({
    SAAS_MODE: "1",
    PUBLIC_URL: "https://cloud.obuntu.dev",
    STRIPE_SECRET_KEY: "sk_test_fake",
    STRIPE_WEBHOOK_SECRET: secret,
    STRIPE_PRICE_TEAM: "price_team_1",
    STRIPE_PRICE_ENTERPRISE: "price_ent_1",
  });
  const t = await newTenant(w, "Billing Co", "owner1");

  // 1. Checkout session creation
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    assert.equal(url, "https://api.stripe.com/v1/checkout/sessions");
    assert.match(String(init?.body), /price_team_1/);
    return new Response(JSON.stringify({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" }), { status: 200 });
  }) as typeof fetch;
  const sess = await createCheckoutSession({ env: w.env, now: w.clock.now, fetchJwks: async () => ({}) }, t.id, "owner1@example.com", { plan: "team" }, fakeFetch);
  assert.equal(sess.id, "cs_test_1");

  // 2. Webhook checkout.session.completed upgrades tenant to team (250 seats)
  const ev = JSON.stringify({
    type: "checkout.session.completed",
    data: { object: { metadata: { tenant_id: t.id, plan: "team" }, customer_details: { email: "billing@co.example" } } },
  });
  const sig = await signStripe(ev, secret, Math.floor(w.clock.now / 1000));
  const whRes = await handleStripeWebhook({ env: w.env, now: w.clock.now, fetchJwks: async () => ({}) }, new Request("https://cloud.obuntu.dev/v1/billing/webhook", {
    method: "POST", headers: { "stripe-signature": sig }, body: ev,
  }));
  assert.equal(whRes.status, 200);
  const after = await w.db.prepare("SELECT plan, seat_limit, billing_email FROM tenants WHERE id=?").bind(t.id).first<{ plan: string; seat_limit: number; billing_email: string }>();
  assert.equal(after?.plan, "team");
  assert.equal(after?.seat_limit, 250);
  assert.equal(after?.billing_email, "billing@co.example");

  // 3. Subscription deleted downgrades back to free (10 seats)
  const delEv = JSON.stringify({ type: "customer.subscription.deleted", data: { object: { metadata: { tenant_id: t.id } } } });
  const delSig = await signStripe(delEv, secret, Math.floor(w.clock.now / 1000));
  assert.equal((await handleStripeWebhook({ env: w.env, now: w.clock.now, fetchJwks: async () => ({}) }, new Request("https://cloud.obuntu.dev/v1/billing/webhook", {
    method: "POST", headers: { "stripe-signature": delSig }, body: delEv,
  }))).status, 200);
  const downgraded = await w.db.prepare("SELECT plan, seat_limit FROM tenants WHERE id=?").bind(t.id).first<{ plan: string; seat_limit: number }>();
  assert.equal(downgraded?.plan, "free");
  assert.equal(downgraded?.seat_limit, 5);
});

test("Platform super-admin API: gated by PLATFORM_ADMIN_EMAILS, lists tenants with usage, and overrides plan", async () => {
  const w = await makeWorld({ SAAS_MODE: "1", PLATFORM_ADMIN_EMAILS: "root@obuntu.dev" });
  const t = await newTenant(w, "Client Co", "owner1");
  // Non-platform admin refused
  assert.equal((await w.api("GET", "/v1/platform/tenants", t.tok)).status, 403);
  // Platform admin allowed
  const rootTok = await w.idp.token({ sub: "root1", email: "root@obuntu.dev", email_verified: true });
  const list = await w.api("GET", "/v1/platform/tenants", rootTok);
  assert.equal(list.status, 200);
  assert.equal(list.data.free_devices, 5);
  assert.equal(list.data.tenants.length, 1);
  assert.equal(list.data.tenants[0].name, "Client Co");
  const patch = await w.api("PATCH", `/v1/platform/tenants/${t.id}`, rootTok, { plan: "usage", suspended: false });
  assert.equal(patch.status, 200);
  assert.equal(patch.data.plan, "usage");
  assert.equal(patch.data.seat_limit, null);
});
