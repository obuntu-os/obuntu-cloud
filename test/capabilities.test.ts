// Phase 2 policy & device capabilities:
//   * Flatpak & Snap allow-lists in signed policies
//   * TPM 2.0 NIST P-256 attestation, `require_tpm` join codes, and downgrade-safe key rotation
//   * Directory + Cloud hybrid mode (`identity_mode: "directory"`, `directory_realm`)
//   * Local-confirmation wipe lifecycle (`delivered` -> `approved_locally` / `declined_locally` / `completed`) and cancellation
import test from "node:test";
import assert from "node:assert/strict";
import { b64, ed25519Generate, ed25519Sign, normaliseCode, utf8 } from "../src/crypto.ts";
import { FakeDevice, makeWorld, newCode, newTenant } from "./helpers.ts";

async function makeP256AttestationKey() {
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const rawPub = new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer);
  return {
    pubB64: b64(rawPub),
    async signQuote(text: string) {
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, utf8(text)));
      return b64(sig);
    },
  };
}

test("Flatpak and Snap allow-list policy sections: validates app IDs and package names and signs bundles", async () => {
  const w = await makeWorld();
  const t = await newTenant(w, "App Policy Org", "owner1");

  const badFlatpak = await w.api("POST", "/v1/policy", t.tok, {
    settings: { flatpak: { enabled: true, allowed_apps: ["not_reverse_dns"] } },
  });
  assert.equal(badFlatpak.status, 400);

  const badSnap = await w.api("POST", "/v1/policy", t.tok, {
    settings: { snap: { enabled: true, allowed_snaps: ["Bad_Upper_Case"] } },
  });
  assert.equal(badSnap.status, 400);

  const good = await w.api("POST", "/v1/policy", t.tok, {
    settings: {
      flatpak: { enabled: true, allowed_remotes: ["flathub"], allowed_apps: ["org.mozilla.firefox", "org.libreoffice.*"], remove_unlisted: true },
      snap: { enabled: false, allowed_snaps: ["chromium"], block_unlisted: true },
    },
  });
  assert.equal(good.status, 201);
  const got = JSON.parse((await w.api("GET", `/v1/policy/${good.data.serial}`, t.tok)).data.bundle);
  assert.deepEqual(got.flatpak.allowed_apps, ["org.mozilla.firefox", "org.libreoffice.*"]);
  assert.equal(got.snap.block_unlisted, true);
});

test("TPM 2.0 NIST P-256 attestation, require_tpm join codes, Directory+Cloud hybrid mode, and downgrade-safe key rotation", async () => {
  const w = await makeWorld();
  const t = await newTenant(w, "Hardware Trust Org", "owner1");

  const jcRes = await w.api("POST", "/v1/join-codes", t.tok, { require_tpm: true, groups: ["corp-laptops"] });
  assert.equal(jcRes.status, 201);
  assert.equal(jcRes.data.require_tpm, true);
  const code = jcRes.data.code as string;

  const dev = await new FakeDevice(w, "hybrid-pc-01").keys();
  const baseBody = await dev.enrolBody(code);

  // Software key attempt against `require_tpm` code fails with `tpm_required` and does NOT burn the code
  const softTry = await w.api("POST", "/v1/enrol", null, baseBody);
  assert.equal(softTry.status, 403);
  assert.equal(softTry.data.error, "tpm_required");

  // Forged TPM 2.0 quote is rejected without burning the code
  const ak = await makeP256AttestationKey();
  const otherAk = await makeP256AttestationKey();
  const norm = normaliseCode(code);
  const badQuote = await otherAk.signQuote(`obuntu-tpm2\n${norm}\n${baseBody.device_pubkey}\n${dev.hostname}`);
  const forgedTry = await w.api("POST", "/v1/enrol", null, {
    ...baseBody, key_type: "tpm2", tpm_ak_pubkey: ak.pubB64, tpm_quote_sig: badQuote,
  });
  assert.equal(forgedTry.data.error, "bad_tpm_attestation");

  // Genuine NIST P-256 TPM quote + Directory+Cloud hybrid identity_mode succeeds
  const goodQuote = await ak.signQuote(`obuntu-tpm2\n${norm}\n${baseBody.device_pubkey}\n${dev.hostname}`);
  const okEnrol = await w.api("POST", "/v1/enrol", null, {
    ...baseBody,
    key_type: "tpm2",
    tpm_ak_pubkey: ak.pubB64,
    tpm_quote_sig: goodQuote,
    identity_mode: "directory",
    directory_realm: "corp.example",
  });
  assert.equal(okEnrol.status, 201);
  assert.equal(okEnrol.data.key_type, "tpm2");
  assert.equal(okEnrol.data.identity_mode, "directory");
  assert.equal(okEnrol.data.directory_realm, "CORP.EXAMPLE");
  dev.id = okEnrol.data.device_id;

  const info = await w.api("GET", `/v1/devices/${dev.id}`, t.tok);
  assert.equal(info.data.key_type, "tpm2");
  assert.equal(info.data.tpm_attested, true);
  assert.equal(info.data.identity_mode, "directory");
  assert.equal(info.data.directory_realm, "CORP.EXAMPLE");

  // Downgrading a TPM 2.0 device to a software key on rotation is refused
  const nextKeys = await ed25519Generate();
  const nextPubB64 = b64(nextKeys.pub);
  const rotProof = b64(await ed25519Sign(nextKeys.pkcs8, utf8(`obuntu-rotate\n${dev.id}\n${nextPubB64}`)));
  const downgrade = await dev.send("POST", "/v1/device/rotate-key", {
    new_pubkey: nextPubB64, proof: rotProof, key_type: "software",
  });
  assert.equal(downgrade.status, 409);
  assert.equal(downgrade.data.error, "tpm_downgrade_refused");

  // Rotating to a new TPM-attested key succeeds; old key stops working and new key works
  const rotQuote = await ak.signQuote(`obuntu-tpm2-rotate\n${dev.id}\n${nextPubB64}`);
  const rotated = await dev.send("POST", "/v1/device/rotate-key", {
    new_pubkey: nextPubB64, proof: rotProof, key_type: "tpm2", tpm_ak_pubkey: ak.pubB64, tpm_quote_sig: rotQuote,
  });
  assert.equal(rotated.status, 200);
  assert.equal((await dev.send("POST", "/v1/device/checkin", {})).status, 401, "old key rejected after rotation");
  dev.pub = nextKeys.pub;
  dev.pkcs8 = nextKeys.pkcs8;
  assert.equal((await dev.send("POST", "/v1/device/checkin", { tpm_backed: true })).status, 200, "rotated key accepted");
});

test("wipe lifecycle with local confirmation and cancellation: cancel propagates to PC, decline keeps PC active, completion revokes PC", async () => {
  const w = await makeWorld();
  const t = await newTenant(w, "Wipe Lifecycle Org", "owner1");
  const dev = new FakeDevice(w, "field-laptop-01");
  await dev.enrol(await newCode(w, t.tok));

  // 1. Queue wipe request, deliver to PC, then admin cancels -> next check-in receives `cancel_actions` once
  const w1 = (await w.api("POST", `/v1/devices/${dev.id}/actions`, t.tok, { kind: "wipe_request" })).data.action_id as string;
  const ck1 = await dev.send("POST", "/v1/device/checkin", {});
  assert.equal(ck1.data.actions[0].id, w1);
  await dev.send("POST", "/v1/device/checkin", { ack: [w1] });
  assert.equal((await w.api("GET", `/v1/devices/${dev.id}/actions`, t.tok)).data.actions[0].state, "delivered");

  const cancelRes = await w.api("DELETE", `/v1/devices/${dev.id}/actions/${w1}`, t.tok);
  assert.equal(cancelRes.status, 200);
  const ckCancel = await dev.send("POST", "/v1/device/checkin", {});
  assert.deepEqual(ckCancel.data.cancel_actions, [w1]);
  const ckCancel2 = await dev.send("POST", "/v1/device/checkin", {});
  assert.deepEqual(ckCancel2.data.cancel_actions, [], "cancellation delivered once");

  // 2. Queue second wipe request -> local user declines on PC -> device stays active, action is final
  const w2 = (await w.api("POST", `/v1/devices/${dev.id}/actions`, t.tok, { kind: "wipe_request" })).data.action_id as string;
  await dev.send("POST", "/v1/device/checkin", { action_reports: [{ id: w2, status: "declined_locally" }] });
  assert.equal((await w.api("DELETE", `/v1/devices/${dev.id}/actions/${w2}`, t.tok)).data.error, "action_already_final");
  assert.equal((await w.api("GET", `/v1/devices/${dev.id}`, t.tok)).data.status, "active");

  // 3. Queue third wipe request -> local user approves and completes wipe -> device is automatically revoked
  const w3 = (await w.api("POST", `/v1/devices/${dev.id}/actions`, t.tok, { kind: "wipe_request" })).data.action_id as string;
  await dev.send("POST", "/v1/device/checkin", { action_reports: [{ id: w3, status: "approved_locally" }] });
  const acts = (await w.api("GET", `/v1/devices/${dev.id}/actions`, t.tok)).data.actions as { id: string; state: string }[];
  assert.equal(acts[0].id, w3);
  assert.equal(acts[0].state, "approved_locally");
  await dev.send("POST", "/v1/device/checkin", { action_reports: [{ id: w3, status: "completed" }] });
  assert.equal((await w.api("GET", `/v1/devices/${dev.id}`, t.tok)).data.status, "revoked");
  assert.equal((await dev.send("POST", "/v1/device/checkin", {})).data.error, "device_revoked");
});
