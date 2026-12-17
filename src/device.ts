// Device side of the API: enrolment with a one-time join code, signed requests, policy fetch,
// check-in (inventory + security checks, no personal data), leave.
import { ed25519Verify, minisignFingerprint, normaliseCode, randomId, sha256hex, unb64, utf8, verifyAttestationKey } from "./crypto.ts";
import { checkRateLimit, consumeNonce } from "./guard.ts";
import { tenantDb } from "./tenancy.ts";
import { HttpError, type Ctx, type D1Like } from "./types.ts";
import { audit, HOST_RE, json, parseJsonCol, readJson, str } from "./util.ts";
import { loadTenant, selectPolicy, type DeviceRow } from "./policy.ts";
import { enforceSeatLimit, recordUsage } from "./accounts.ts";

export const INTERVAL_SECONDS = 3600;
const SKEW_MS = 5 * 60_000;
const OS_RE = /^[A-Za-z0-9 ._()+\/-]{1,64}$/;
const VER_RE = /^[A-Za-z0-9._+~-]{1,32}$/;
const CHECK_RE = /^[A-Z]{2,4}-\d{2}$/;
const REALM_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,124}[A-Za-z0-9])?$/;

/** What a device signs for every request after enrolment. */
export const signingString = (method: string, pathQuery: string, ts: string, nonce: string, bodyHash: string, deviceId: string) =>
  `OBUNTU1\n${method}\n${pathQuery}\n${ts}\n${nonce}\n${bodyHash}\n${deviceId}`;

export async function enrol(ctx: Ctx, req: Request): Promise<Response> {
  const peer = req.headers.get("cf-connecting-ip") ?? "";
  if (peer) await checkRateLimit(ctx, `ip:${peer}`, `enrol:${peer}`, 60, 600);
  const b = await readJson(req, 16 * 1024);
  const code = normaliseCode(String(b.code ?? ""));
  if (code.length !== 16) throw new HttpError(403, "invalid_code");
  const pubB64 = str(b.device_pubkey, "device_pubkey", /^[A-Za-z0-9+/]{43}=$/);
  const hostname = str(b.hostname, "hostname", HOST_RE, 63);
  const pub = unb64(pubB64);
  const proof = unb64(str(b.proof, "proof", /^[A-Za-z0-9+/=]{80,100}$/));
  if (!(await ed25519Verify(pub, proof, utf8(`obuntu-enrol\n${code}\n${pubB64}\n${hostname}`)))) throw new HttpError(403, "bad_proof");

  const keyType = b.key_type === undefined ? "software" : b.key_type === "tpm2" || b.key_type === "software" ? b.key_type : null;
  if (!keyType) throw new HttpError(400, "bad_field", "key_type must be software or tpm2");
  let tpmAttestation: string | null = null;
  if (keyType === "tpm2") {
    const akB64 = str(b.tpm_ak_pubkey, "tpm_ak_pubkey", /^[A-Za-z0-9+/=]{40,400}$/, 400);
    const quoteB64 = str(b.tpm_quote_sig, "tpm_quote_sig", /^[A-Za-z0-9+/=]{60,240}$/, 240);
    let akBytes: Uint8Array, quoteBytes: Uint8Array;
    try { akBytes = unb64(akB64); quoteBytes = unb64(quoteB64); } catch { throw new HttpError(400, "bad_field", "invalid base64 TPM attestation"); }
    if (!(await verifyAttestationKey(akBytes, quoteBytes, utf8(`obuntu-tpm2\n${code}\n${pubB64}\n${hostname}`))))
      throw new HttpError(403, "bad_tpm_attestation", "TPM 2.0 attestation quote verification failed");
    tpmAttestation = await sha256hex(akBytes);
  }

  const identityMode = b.identity_mode === undefined ? "local" : b.identity_mode === "directory" || b.identity_mode === "local" ? b.identity_mode : null;
  if (!identityMode) throw new HttpError(400, "bad_field", "identity_mode must be local or directory");
  const directoryRealm = identityMode === "directory"
    ? str(b.directory_realm, "directory_realm", REALM_RE, 126).toUpperCase()
    : null;

  const deviceId = randomId();
  const hash = await sha256hex(code);
  const pre = await ctx.env.DB.prepare("SELECT require_tpm FROM join_codes WHERE code_hash=? AND used_at IS NULL AND expires_at>?")
    .bind(hash, ctx.now).first<{ require_tpm: number }>();
  if (!pre) throw new HttpError(403, "invalid_code");
  if (pre.require_tpm && keyType !== "tpm2")
    throw new HttpError(403, "tpm_required", "this join code requires a TPM 2.0 hardware-backed device key");

  // One-use: the claim is a single conditional UPDATE, so two devices cannot both win it.
  const claimed = await ctx.env.DB.prepare(
    "UPDATE join_codes SET used_at=?, used_by_device=? WHERE code_hash=? AND used_at IS NULL AND expires_at>? AND (require_tpm=0 OR ?=1) RETURNING tenant_id, ring, groups")
    .bind(ctx.now, deviceId, hash, ctx.now, keyType === "tpm2" ? 1 : 0).first<{ tenant_id: string; ring: string; groups: string }>();
  if (!claimed) throw new HttpError(403, "invalid_code");        // wrong, used and expired look the same
  const t = await loadTenant(ctx, claimed.tenant_id);
  const db = await tenantDb(ctx, t);
  await enforceSeatLimit(ctx, t.id, db);
  await db.prepare(
    "INSERT INTO devices (id, tenant_id, hostname, pubkey, key_type, tpm_attestation, identity_mode, directory_realm, ring, groups, enrolled_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ).bind(deviceId, t.id, hostname, pubB64, keyType, tpmAttestation, identityMode, directoryRealm, claimed.ring, claimed.groups, ctx.now).run();
  await ctx.env.DB.prepare("INSERT OR REPLACE INTO device_routes (device_id, tenant_id) VALUES (?,?)")
    .bind(deviceId, t.id).run();
  await audit(ctx, t.id, `device:${deviceId}`, "device.enrol", `${hostname} (${keyType}, ${identityMode}${directoryRealm ? ":" + directoryRealm : ""})`, db);
  return json({
    device_id: deviceId, org: t.name, tenant_pubkey: t.signing_pub, fingerprint: await minisignFingerprint(t.signing_pub),
    ring: claimed.ring, groups: parseJsonCol(claimed.groups, []), key_type: keyType,
    identity_mode: identityMode, directory_realm: directoryRealm, interval_seconds: INTERVAL_SECONDS,
  }, 201);
}

export interface AuthedDevice extends DeviceRow { pubkey: string; key_type?: string; status: string; db: D1Like }

/** Verify the Ed25519 signature on a device request, its freshness and its nonce. */
export async function authDevice(ctx: Ctx, req: Request, rawBody: string): Promise<AuthedDevice> {
  const h = (n: string) => req.headers.get(n) ?? "";
  const deviceId = h("x-obuntu-device"), ts = h("x-obuntu-timestamp"), nonce = h("x-obuntu-nonce"), sig = h("x-obuntu-signature");
  if (!/^[0-9a-f]{32}$/.test(deviceId) || !/^\d{13}$/.test(ts) || !/^[A-Za-z0-9_-]{8,64}$/.test(nonce) || !sig)
    throw new HttpError(401, "unauthenticated");
  const route = (await ctx.env.DB.prepare("SELECT tenant_id FROM device_routes WHERE device_id=?").bind(deviceId).first<{ tenant_id: string }>()) ??
    (await ctx.env.DB.prepare("SELECT tenant_id FROM devices WHERE id=?").bind(deviceId).first<{ tenant_id: string }>());
  if (!route) throw new HttpError(401, "unauthenticated");
  const t = await loadTenant(ctx, route.tenant_id);
  const db = await tenantDb(ctx, t);
  const d = await db.prepare("SELECT id, tenant_id, hostname, ring, groups, pubkey, key_type, status FROM devices WHERE id=? AND tenant_id=?")
    .bind(deviceId, t.id).first<Omit<AuthedDevice, "db">>();
  if (!d) throw new HttpError(401, "unauthenticated");
  if (Math.abs(Number(ts) - ctx.now) > SKEW_MS) throw new HttpError(401, "clock_skew", "device clock is more than 5 minutes off");
  const url = new URL(req.url);
  const msg = signingString(req.method, url.pathname + url.search, ts, nonce, await sha256hex(rawBody), deviceId);
  let sigBytes: Uint8Array;
  try { sigBytes = unb64(sig); } catch { throw new HttpError(401, "unauthenticated"); }
  if (!(await ed25519Verify(unb64(d.pubkey), sigBytes, utf8(msg)))) throw new HttpError(401, "unauthenticated");
  if (d.status !== "active") throw new HttpError(401, "device_revoked", "this device was removed by an administrator");
  await consumeNonce(ctx, d.tenant_id, deviceId, nonce, Number(ts), 2 * SKEW_MS, { db, jurisdiction: t.jurisdiction });
  return { ...d, db };
}

export async function policyFor(ctx: Ctx, req: Request): Promise<Response> {
  const d = await authDevice(ctx, req, "");
  const have = Number(new URL(req.url).searchParams.get("have") ?? 0);
  if (!Number.isInteger(have) || have < 0) throw new HttpError(400, "bad_field", "have");
  await d.db.prepare("UPDATE devices SET last_seen=? WHERE id=?").bind(ctx.now, d.id).run();
  const p = await selectPolicy(ctx, await loadTenant(ctx, d.tenant_id), d, have);
  if (!p) return new Response(null, { status: 204 });
  const etag = `"policy-${d.tenant_id}-${p.serial}"`;
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
  return json(p, 200, { etag });
}

// The ONLY fields a check-in may carry. Anything else (free text, user names, paths, IPs, MACs,
// serial numbers) is dropped here, whatever a client sends.
export function sanitiseCheckin(b: Record<string, unknown>) {
  const bool = (v: unknown) => (typeof v === "boolean" ? v : null);
  const count = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < 100000 ? (v as number) : null);
  const checks = Array.isArray(b.checks) ? b.checks.slice(0, 100)
    .filter((c) => c && typeof c.id === "string" && CHECK_RE.test(c.id) && typeof c.pass === "boolean")
    .map((c) => ({ id: c.id as string, pass: c.pass as boolean })) : [];
  const word = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : null);
  return {
    client_version: word(b.client_version, VER_RE), os_version: word(b.os_version, OS_RE), kernel: word(b.kernel, OS_RE),
    arch: word(b.arch, /^[a-z0-9_]{1,16}$/), updates_pending: count(b.updates_pending),
    security_updates_pending: count(b.security_updates_pending), reboot_required: bool(b.reboot_required),
    disk_encrypted: bool(b.disk_encrypted), secure_boot: bool(b.secure_boot), firewall_enabled: bool(b.firewall_enabled),
    tpm_backed: bool(b.tpm_backed),
    identity_mode: word(b.identity_mode, /^(local|directory)$/),
    directory_realm: typeof b.directory_realm === "string" && REALM_RE.test(b.directory_realm) ? b.directory_realm.toUpperCase() : null,
    policy_serial: count(b.policy_serial), policy_stale: bool(b.policy_stale),
    ce_status: word(b.ce_status, /^(PASS|WARN|FAIL|unknown)$/) ?? "unknown", checks,
  };
}

const ACTION_STATES = new Set(["delivered", "approved_locally", "declined_locally", "completed"]);

export async function checkin(ctx: Ctx, req: Request): Promise<Response> {
  const raw = await req.text();
  if (raw.length > 64 * 1024) throw new HttpError(413, "too_large");
  const d = await authDevice(ctx, req, raw);
  let b: Record<string, unknown> = {};
  try { b = raw ? JSON.parse(raw) : {}; } catch { throw new HttpError(400, "bad_json"); }
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "bad_json");
  const clean = sanitiseCheckin(b);
  if (clean.identity_mode) {
    const realm = clean.identity_mode === "directory" ? clean.directory_realm : null;
    await d.db.prepare("UPDATE devices SET last_seen=?, last_checkin=?, identity_mode=?, directory_realm=COALESCE(?, CASE WHEN ?='local' THEN NULL ELSE directory_realm END) WHERE id=?")
      .bind(ctx.now, JSON.stringify(clean), clean.identity_mode, realm, clean.identity_mode, d.id).run();
  } else {
    await d.db.prepare("UPDATE devices SET last_seen=?, last_checkin=? WHERE id=?").bind(ctx.now, JSON.stringify(clean), d.id).run();
  }
  await recordUsage(ctx, d.tenant_id, { checkins: 1 });

  const acks = Array.isArray(b.ack) ? b.ack.filter((x) => typeof x === "string" && /^[0-9a-f]{32}$/.test(x)).slice(0, 20) : [];
  for (const a of acks) {
    await d.db.prepare(
      "UPDATE device_actions SET acked_at=?, updated_at=?, state = CASE WHEN kind='lock' THEN 'completed' ELSE 'delivered' END WHERE id=? AND device_id=? AND tenant_id=? AND acked_at IS NULL AND state='queued'",
    ).bind(ctx.now, ctx.now, a, d.id, d.tenant_id).run();
  }

  if (Array.isArray(b.action_reports)) {
    for (const rep of b.action_reports.slice(0, 20)) {
      if (!rep || typeof rep !== "object") continue;
      const aid = String((rep as Record<string, unknown>).id ?? "");
      const status = String((rep as Record<string, unknown>).status ?? "");
      if (!/^[0-9a-f]{32}$/.test(aid) || !ACTION_STATES.has(status)) continue;
      const row = await d.db.prepare("SELECT kind, state FROM device_actions WHERE id=? AND device_id=? AND tenant_id=?")
        .bind(aid, d.id, d.tenant_id).first<{ kind: string; state: string }>();
      if (!row || row.state === "cancelled" || row.state === "completed") continue;
      await d.db.prepare("UPDATE device_actions SET acked_at=COALESCE(acked_at, ?), updated_at=?, state=? WHERE id=? AND device_id=? AND tenant_id=?")
        .bind(ctx.now, ctx.now, status, aid, d.id, d.tenant_id).run();
      if (status !== "delivered") {
        await audit(ctx, d.tenant_id, `device:${d.id}`, `device.${row.kind}.${status}`, `${d.hostname} (${aid})`, d.db);
      }
      if (row.kind === "wipe_request" && status === "completed") {
        await d.db.prepare("UPDATE devices SET status='revoked' WHERE id=? AND tenant_id=?").bind(d.id, d.tenant_id).run();
      }
    }
  }

  const { results } = await d.db.prepare("SELECT id, kind FROM device_actions WHERE device_id=? AND tenant_id=? AND acked_at IS NULL AND state='queued' ORDER BY requested_at LIMIT 10")
    .bind(d.id, d.tenant_id).all<{ id: string; kind: string }>();
  const { results: cancelled } = await d.db.prepare(
    "SELECT id FROM device_actions WHERE device_id=? AND tenant_id=? AND state='cancelled' AND acked_at IS NOT NULL AND cancel_delivered_at IS NULL LIMIT 10",
  ).bind(d.id, d.tenant_id).all<{ id: string }>();
  for (const c of cancelled) {
    await d.db.prepare("UPDATE device_actions SET cancel_delivered_at=? WHERE id=? AND tenant_id=?").bind(ctx.now, c.id, d.tenant_id).run();
  }
  let policy: Awaited<ReturnType<typeof selectPolicy>> | undefined;
  if (b.want_policy === true) {
    const have = Number.isInteger(b.have_policy) && (b.have_policy as number) >= 0
      ? (b.have_policy as number)
      : (clean.policy_serial ?? 0);
    policy = await selectPolicy(ctx, await loadTenant(ctx, d.tenant_id), d, have);
  }
  return json({
    ok: true,
    actions: results,
    cancel_actions: cancelled.map((c) => c.id),
    ...(b.want_policy === true ? { policy: policy ?? null } : {}),
    interval_seconds: INTERVAL_SECONDS,
    server_time: ctx.now,
  });
}

export async function rotateKey(ctx: Ctx, req: Request): Promise<Response> {
  const raw = await req.text();
  if (raw.length > 16 * 1024) throw new HttpError(413, "too_large");
  const d = await authDevice(ctx, req, raw);
  let b: Record<string, unknown> = {};
  try { b = raw ? JSON.parse(raw) : {}; } catch { throw new HttpError(400, "bad_json"); }
  const newPubB64 = str(b.new_pubkey, "new_pubkey", /^[A-Za-z0-9+/]{43}=$/);
  const proof = unb64(str(b.proof, "proof", /^[A-Za-z0-9+/=]{80,100}$/));
  if (!(await ed25519Verify(unb64(newPubB64), proof, utf8(`obuntu-rotate\n${d.id}\n${newPubB64}`))))
    throw new HttpError(403, "bad_proof");
  const curType = d.key_type ?? "software";
  const nextType = b.key_type === undefined ? curType : b.key_type === "tpm2" || b.key_type === "software" ? b.key_type : null;
  if (!nextType) throw new HttpError(400, "bad_field", "key_type must be software or tpm2");
  if (curType === "tpm2" && nextType !== "tpm2")
    throw new HttpError(409, "tpm_downgrade_refused", "a TPM 2.0 device cannot downgrade to a software key");
  let tpmAttestation: string | null = null;
  if (nextType === "tpm2") {
    const akB64 = str(b.tpm_ak_pubkey, "tpm_ak_pubkey", /^[A-Za-z0-9+/=]{40,400}$/, 400);
    const quoteB64 = str(b.tpm_quote_sig, "tpm_quote_sig", /^[A-Za-z0-9+/=]{60,240}$/, 240);
    let akBytes: Uint8Array, quoteBytes: Uint8Array;
    try { akBytes = unb64(akB64); quoteBytes = unb64(quoteB64); } catch { throw new HttpError(400, "bad_field", "invalid base64 TPM attestation"); }
    if (!(await verifyAttestationKey(akBytes, quoteBytes, utf8(`obuntu-tpm2-rotate\n${d.id}\n${newPubB64}`))))
      throw new HttpError(403, "bad_tpm_attestation", "TPM 2.0 attestation quote verification failed");
    tpmAttestation = await sha256hex(akBytes);
  }
  await d.db.prepare("UPDATE devices SET pubkey=?, key_type=?, tpm_attestation=COALESCE(?, tpm_attestation) WHERE id=? AND tenant_id=?")
    .bind(newPubB64, nextType, tpmAttestation, d.id, d.tenant_id).run();
  await audit(ctx, d.tenant_id, `device:${d.id}`, "device.key.rotate", `${d.hostname} (${nextType})`, d.db);
  return json({ ok: true, key_type: nextType });
}

export async function leave(ctx: Ctx, req: Request): Promise<Response> {
  const d = await authDevice(ctx, req, await req.text());
  await d.db.prepare("UPDATE devices SET status='revoked' WHERE id=? AND tenant_id=?").bind(d.id, d.tenant_id).run();
  await audit(ctx, d.tenant_id, `device:${d.id}`, "device.leave", d.hostname, d.db);
  return json({ ok: true });
}
