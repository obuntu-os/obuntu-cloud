// SIEM webhooks & Cloudflare Queues consumer: SSRF protection, AES-GCM wrapped secrets,
// HMAC-SHA256 payload signatures, Queue retry / ack semantics, and async compliance snapshots.
import test from "node:test";
import assert from "node:assert/strict";
import { createArchive } from "../src/archive.ts";
import { handle } from "../src/index.ts";
import type { QueueLike, QueueMessageLike } from "../src/types.ts";
import { chatKind, processQueueBatch, sentence, signWebhookPayload, type QueueJob } from "../src/webhooks.ts";
import { FakeDevice, makeWorld, newCode, newTenant } from "./helpers.ts";

function makeQueue() {
  const pending: QueueJob[] = [];
  const queue: QueueLike<QueueJob> = {
    async send(msg) { pending.push(structuredClone(msg)); },
  };
  return {
    queue,
    pending,
    drainBatch() {
      const items = pending.splice(0, pending.length);
      const outcomes: { job: QueueJob; acked: boolean; retried: boolean }[] = [];
      const messages: QueueMessageLike<QueueJob>[] = items.map((job) => {
        const rec = { job, acked: false, retried: false };
        outcomes.push(rec);
        return {
          body: job,
          ack() { rec.acked = true; },
          retry() { rec.retried = true; },
        };
      });
      return { batch: { messages }, outcomes };
    },
  };
}

test("SIEM webhooks: blocks SSRF URLs, wraps secret at rest, and enforces role capabilities", async () => {
  const w = await makeWorld();
  const t = await newTenant(w, "Acme SOC", "owner1");
  await w.api("POST", "/v1/admins", t.tok, { email: "aud@example.com", role: "auditor" });
  const audTok = await w.admin("aud");

  const badUrls = [
    "http://siem.example.com/hook",
    "https://user:pass@siem.example.com/hook",
    "https://localhost/hook",
    "https://siem.local/hook",
    "https://127.0.0.1/hook",
    "https://10.1.2.3/hook",
    "https://172.20.0.1/hook",
    "https://192.168.1.5/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/hook",
    "https://[fd00::1]/hook",
  ];
  for (const url of badUrls) {
    const r = await w.api("POST", "/v1/webhooks", t.tok, { url });
    assert.equal(r.status, 400, `expected SSRF block for ${url}`);
  }

  assert.equal((await w.api("POST", "/v1/webhooks", audTok, { url: "https://siem.example.com/hook" })).status, 403);
  const created = await w.api("POST", "/v1/webhooks", t.tok, {
    name: "Primary SIEM",
    url: "https://siem.example.com/ingest",
    events: ["device.*", "compliance.archive"],
  });
  assert.equal(created.status, 201);
  assert.match(created.data.secret, /^whsec_[0-9a-f]{48}$/);

  // Secret is wrapped at rest in SQLite and never returned by GET /v1/webhooks
  const rawRows = JSON.stringify(w.db.raw.prepare("SELECT * FROM webhooks").all());
  assert.ok(!rawRows.includes(created.data.secret), "raw webhook secret is never stored in cleartext");
  const listed = await w.api("GET", "/v1/webhooks", audTok);
  assert.equal(listed.status, 200);
  assert.equal(listed.data.webhooks.length, 1);
  assert.equal("secret" in listed.data.webhooks[0], false);
});

test("Cloudflare Queues consumer: delivers HMAC-signed SIEM events, retries 5xx, and runs queued snapshots", async () => {
  const q = makeQueue();
  const w = await makeWorld({ EVENTS_QUEUE: q.queue });
  const t = await newTenant(w, "Queue Org", "owner1");

  const hook = await w.api("POST", "/v1/webhooks", t.tok, {
    name: "Fleet Events",
    url: "https://siem.example.com/events",
    events: ["device.*", "compliance.archive"],
  });
  const secret = hook.data.secret as string;
  q.pending.length = 0; // clear the webhook.create event

  // `joincode.create` does not match `device.*`; `device.enrol` does
  const code = await newCode(w, t.tok);
  const dev = new FakeDevice(w, "pc-siem-01");
  await dev.enrol(code);
  assert.equal(q.pending.length, 2);

  // First consumer pass: simulate SIEM receiver returning 503 -> matching event retries, non-matching event acks
  const received: { headers: Headers; body: string }[] = [];
  let nextStatus = 503;
  const sender = async (_u: string, init: RequestInit) => {
    received.push({ headers: new Headers(init.headers), body: String(init.body) });
    return new Response("busy", { status: nextStatus });
  };

  const pass1 = q.drainBatch();
  await processQueueBatch(pass1.batch, w.env, { now: w.clock.now, sendWebhook: sender });
  assert.equal(received.length, 1, "only matching device.enrol event was sent");
  assert.equal(pass1.outcomes[0].acked, true, "non-matching joincode.create was acked");
  assert.equal(pass1.outcomes[1].retried, true, "503 response requested Queue retry");

  // Retry succeeds with HTTP 202 and valid HMAC-SHA256 signature
  nextStatus = 202;
  let ackedRetry = false;
  await processQueueBatch({
    messages: [{ body: pass1.outcomes[1].job, ack() { ackedRetry = true; }, retry() {} }],
  }, w.env, { now: w.clock.now, sendWebhook: sender });
  assert.equal(ackedRetry, true);
  const last = received[received.length - 1];
  const tsHeader = Number(last.headers.get("x-obuntu-timestamp"));
  const expectedSig = await signWebhookPayload(secret, tsHeader, last.body);
  assert.equal(last.headers.get("x-obuntu-signature-256"), expectedSig);
  assert.equal(JSON.parse(last.body).action, "device.enrol");

  // Queued async compliance snapshot (`POST /v1/compliance/archives` with `{ async: true }`)
  const snapReq = await w.api("POST", "/v1/compliance/archives", t.tok, { label: "Nightly SIEM Snapshot", retention_days: 60, async: true });
  assert.equal(snapReq.status, 202);
  assert.equal(snapReq.data.queued, true);
  const snapPass = q.drainBatch();
  await processQueueBatch(
    snapPass.batch,
    w.env,
    { now: w.clock.now, sendWebhook: sender },
    (c, tid, actor, params) => createArchive(c, tid, actor, params),
  );
  assert.equal(snapPass.outcomes[0].acked, true);
  const archives = await w.api("GET", "/v1/compliance/archives", t.tok);
  assert.equal(archives.data.archives.length, 1);
  assert.equal(archives.data.archives[0].label, "Nightly SIEM Snapshot");

  // Direct fallback without EVENTS_QUEUE: delivers inline and never breaks primary request on webhook failure
  const wDirect = await makeWorld();
  const t2 = await newTenant(wDirect, "Direct Org", "owner2");
  const deliveries: string[] = [];
  const callDirect = (req: Request, fail = false) =>
    handle(req, wDirect.env, {
      now: wDirect.clock.now,
      fetchJwks: async () => wDirect.idp.jwks,
      sendWebhook: async (_u, init) => {
        if (fail) throw new Error("network down");
        deliveries.push(String(init.body));
        return new Response("ok", { status: 200 });
      },
    });
  const wh2 = await (await callDirect(new Request("https://cloud.example.com/v1/webhooks", {
    method: "POST",
    headers: { authorization: `Bearer ${t2.tok}`, "content-type": "application/json" },
    body: JSON.stringify({ url: "https://siem.example.com/direct", events: ["*"] }),
  }))).json<any>();
  const ping = await (await callDirect(new Request(`https://cloud.example.com/v1/webhooks/${wh2.id}/test`, {
    method: "POST",
    headers: { authorization: `Bearer ${t2.tok}`, "content-type": "application/json" },
    body: "{}",
  }))).json<any>();
  assert.equal(ping.ok, true);
  assert.ok(deliveries.some((b) => JSON.parse(b).action === "webhook.ping"));

  // Even when webhook transport throws, creating a join code still succeeds
  const jcRes = await callDirect(new Request("https://cloud.example.com/v1/join-codes", {
    method: "POST",
    headers: { authorization: `Bearer ${t2.tok}`, "content-type": "application/json" },
    body: "{}",
  }), true);
  assert.equal(jcRes.status, 201);
});

test("chat messages: plain sentences for Discord, Slack and ntfy; their address stays hidden", async () => {
  const w = await makeWorld({ PUBLIC_URL: "https://cloud.example.com" }), t = await newTenant(w, "Example Ltd", "owner1"), sent: { url: string; init: RequestInit }[] = [];
  const call = async (m: string, p: string, b?: unknown) => (await handle(new Request("https://cloud.example.com" + p, { method: m, headers: { authorization: `Bearer ${t.tok}`, "content-type": "application/json" }, body: b ? JSON.stringify(b) : undefined }), w.env,
    { now: w.clock.now, fetchJwks: async () => w.idp.jwks, sendWebhook: async (url, init) => { sent.push({ url, init }); return new Response(null, { status: 204 }); } })).json() as Promise<any>;
  const ids: string[] = [];
  for (const url of ["https://discord.com/api/webhooks/1/TOKEN", "https://hooks.slack.com/services/T/B/TOKEN", "https://ntfy.sh/my-topic-TOKEN"]) ids.push((await call("POST", "/v1/webhooks", { name: "Team", url, events: ["deploy.failed"] })).id ?? "none");
  assert.equal(ids.includes("none"), false);
  const list = await call("GET", "/v1/webhooks");
  assert.ok(!JSON.stringify(list).includes("TOKEN"));
  for (const h of list.webhooks) await call("POST", `/v1/webhooks/${h.id}/test`, {});
  assert.equal(sent.length, list.webhooks.length); assert.equal(sent.length, 3);
  for (const { url, init } of sent) {
    assert.ok(url.includes("TOKEN"), "delivered to the real address"); assert.ok(!("x-obuntu-signature-256" in (init.headers as object)));
    if (url.includes("discord")) assert.deepEqual(JSON.parse(String(init.body)).allowed_mentions, { parse: [] });
    assert.match(String(init.body), /arrive here/);
  }
  assert.equal(sentence("deploy.failed", "Shop $&", "x"), "❌ Shop $&: the new version did not work");
  assert.equal(chatKind("https://discord.com.evil.example/api/webhooks/1/x"), null); assert.equal(chatKind("https://example.com"), null);
});
