// Signed compliance evidence archives: R2 object storage (`EVIDENCE_BUCKET`) + D1/SQLite fallback,
// minisign cryptographic verification, BYO detached signing, retention locks, and cron pruning.
import test from "node:test";
import assert from "node:assert/strict";
import { pruneExpiredArchives } from "../src/archive.ts";
import { minisignSign, minisignVerify, newSigningKey, sha256hex, utf8 } from "../src/crypto.ts";
import type { R2BucketLike } from "../src/types.ts";
import { FakeDevice, makeWorld, newCode, newTenant } from "./helpers.ts";

const DAY = 86_400_000;

function makeR2Bucket(): R2BucketLike & { objects: Map<string, { body: string; meta?: Record<string, string> }> } {
  const objects = new Map<string, { body: string; meta?: Record<string, string> }>();
  return {
    objects,
    async put(key, value, options) {
      const text = typeof value === "string" ? value : new TextDecoder().decode(value);
      objects.set(key, { body: text, meta: options?.customMetadata });
    },
    async get(key) {
      const hit = objects.get(key);
      return hit ? { async text() { return hit.body; } } : null;
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
  };
}

test("R2 evidence archive: signs exact report bytes, enforces retention locks, detects tampering, and prunes on expiry", async () => {
  const bucket = makeR2Bucket();
  const w = await makeWorld({ EVIDENCE_BUCKET: bucket });
  const t = await newTenant(w, "Acme Assessment", "owner1");
  await w.api("POST", "/v1/admins", t.tok, { email: "aud@example.com", role: "auditor" });
  const audTok = await w.admin("aud");

  const d = new FakeDevice(w, "pc-ce-01");
  await d.enrol(await newCode(w, t.tok));
  await d.send("POST", "/v1/device/checkin", {
    os_version: "Obuntu 26.04", ce_status: "PASS", security_updates_pending: 0,
    checks: ["CE-01", "CE-02", "CE-03", "CE-04", "CE-05", "CE-06", "CE-07", "CE-08", "OS-01", "SY-01", "AV-01", "QL-01"].map((id) => ({ id, pass: true })),
  });

  // Auditor cannot create archives, owner/admin can
  assert.equal((await w.api("POST", "/v1/compliance/archives", audTok, { retention_days: 30 })).status, 403);
  const created = await w.api("POST", "/v1/compliance/archives", t.tok, { label: "Q4 CE+ Evidence", retention_days: 90, locked: true });
  assert.equal(created.status, 201);
  assert.equal(created.data.storage, "r2");
  assert.equal(created.data.signed, true);
  assert.equal(created.data.locked, true);
  assert.equal(created.data.summary.compliant, 1);

  const aid = created.data.id as string;
  // Body is NOT stored inline in D1 when R2 is bound
  const row = w.db.raw.prepare("SELECT body, r2_key FROM evidence_archives WHERE id=?").get(aid) as { body: string | null; r2_key: string };
  assert.equal(row.body, null);
  assert.ok(bucket.objects.has(row.r2_key) && bucket.objects.has(`${row.r2_key}.minisig`));

  // Auditor can list and download raw report + signature, and minisign verifies byte-for-byte against tenant key
  const list = await w.api("GET", "/v1/compliance/archives", audTok);
  assert.equal(list.data.archives.length, 1);
  const rawRep = await w.call(new Request(`https://cloud.example.com/v1/compliance/archives/${aid}?part=report`, { headers: { authorization: `Bearer ${audTok}` } }));
  const rawText = await rawRep.text();
  const rawSig = await (await w.call(new Request(`https://cloud.example.com/v1/compliance/archives/${aid}?part=signature`, { headers: { authorization: `Bearer ${audTok}` } }))).text();
  assert.equal(await sha256hex(rawText), created.data.sha256);
  assert.equal(rawRep.headers.get("x-obuntu-sha256"), created.data.sha256);
  const verified = await minisignVerify(utf8(rawText), rawSig, t.pub);
  assert.match(verified.trustedComment, new RegExp(`archive=${aid}`));

  // Retention lock prevents early deletion even by the owner
  assert.equal((await w.api("DELETE", `/v1/compliance/archives/${aid}`, t.tok)).data.error, "retention_locked");

  // Integrity check catches R2 payload tampering
  const orig = bucket.objects.get(row.r2_key)!.body;
  bucket.objects.set(row.r2_key, { body: orig + " " });
  assert.equal((await w.api("GET", `/v1/compliance/archives/${aid}`, audTok)).status, 500);
  bucket.objects.set(row.r2_key, { body: orig });

  // Cron retention sweep leaves unexpired snapshots untouched, then deletes them once `retain_until` passes
  assert.equal(await pruneExpiredArchives({ env: w.env, now: w.clock.now + 30 * DAY, fetchJwks: async () => ({}) }), 0);
  assert.equal(await pruneExpiredArchives({ env: w.env, now: w.clock.now + 91 * DAY, fetchJwks: async () => ({}) }), 1);
  assert.equal(bucket.objects.size, 0);
  assert.equal((await w.api("GET", "/v1/compliance/archives", audTok)).data.archives.length, 0);
});

test("BYO-key tenant + DB fallback archive: stores inline without R2 and accepts a verified detached minisign signature", async () => {
  const w = await makeWorld();
  const byoKey = await newSigningKey();
  const t = await newTenant(w, "BYO Org", "owner1", { signing_mode: "byo", signing_pubkey: byoKey.pubLine });

  const created = await w.api("POST", "/v1/compliance/archives", t.tok, { retention_days: 30, locked: false });
  assert.equal(created.status, 201);
  assert.equal(created.data.storage, "db");
  assert.equal(created.data.signed, false);
  const aid = created.data.id as string;

  // Unsigned archive returns 404 on ?part=signature until signed
  assert.equal((await w.api("GET", `/v1/compliance/archives/${aid}?part=signature`, t.tok)).status, 404);

  const rawText = await (await w.call(new Request(`https://cloud.example.com/v1/compliance/archives/${aid}?part=report`, { headers: { authorization: `Bearer ${t.tok}` } }))).text();
  const wrongKey = await newSigningKey();
  const badSig = await minisignSign(wrongKey.pkcs8, wrongKey.pubLine, utf8(rawText), "wrong");
  assert.equal((await w.api("PUT", `/v1/compliance/archives/${aid}/signature`, t.tok, { signature: badSig })).data.error, "bad_signature");

  const goodSig = await minisignSign(byoKey.pkcs8, byoKey.pubLine, utf8(rawText), `byo archive=${aid}`);
  assert.equal((await w.api("PUT", `/v1/compliance/archives/${aid}/signature`, t.tok, { signature: goodSig })).status, 200);
  assert.equal((await w.api("GET", `/v1/compliance/archives/${aid}`, t.tok)).data.signed, true);

  // Unlocked archive can be deleted by owner/admin
  assert.equal((await w.api("DELETE", `/v1/compliance/archives/${aid}`, t.tok)).status, 200);
});
