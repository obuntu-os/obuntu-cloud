// Administrator API. Every handler works on ONE tenant, chosen from the signed-in admin's
// membership, and every SQL statement filters on that tenant_id.
import { minisignFingerprint, newJoinCode, newSigningKey, normaliseCode, parseMinisignPub, randomId, sha256hex, wrapKey } from "./crypto.ts";
import { actorFromRequest, issuers } from "./oidc.ts";
import { HttpError, type Actor, type Ctx, type Role } from "./types.ts";
import { matrix, normaliseRole, require_, ROLES, type Cap } from "./roles.ts";
import { audit, groupsOf, iso, json, NAME_RE, parseJsonCol, readJson, RING_RE, str } from "./util.ts";
import { loadTenant, publishByo, publishService } from "./policy.ts";
import { parseRingGate, policyRolloutReport, setPolicyRolloutState, validateRingGate } from "./rollout.ts";
import { complianceReport, toCsv } from "./compliance.ts";
import { createArchive, deleteArchive, getArchive, listArchives, signByoArchive } from "./archive.ts";
import { createScimToken, listGroups, listScimTokens, revokeScimToken } from "./scim.ts";
import { createWebhook, deleteWebhook, listWebhooks, patchWebhook, testWebhook, type SnapshotJob } from "./webhooks.ts";
import { locationHintFor, parseJurisdiction, tenantDb, tenantDbById, validateDbBinding } from "./tenancy.ts";
import { createInvite, getTenantPlan, listInvites, patchTenantPlan, revokeInvite } from "./accounts.ts";
import { createCheckoutSession } from "./billing.ts";
import { createPqBackup, eraseTenantData, exportTenantData, grantSupportAccess, revokeSupportAccess } from "./gdpr.ts";

export interface AdminCtx { actor: Actor; tenantId: string; role: Role; label: string }

export async function adminAuth(ctx: Ctx, req: Request): Promise<{ actor: Actor; memberships: { id: string; tenant_id: string; role: Role; sub: string | null }[] }> {
  const actor = await actorFromRequest(req, ctx);
  const trust = issuers(ctx.env).find((i) => i.issuer === actor.issuer);
  const email = trust?.trust_email ? actor.email : "";
  const { results } = await ctx.env.DB.prepare(
    "SELECT id, tenant_id, role, sub FROM admins WHERE issuer=? AND (sub=? OR (sub IS NULL AND ?<>'' AND email=?))")
    .bind(actor.issuer, actor.sub, email, email).all<{ id: string; tenant_id: string; role: Role; sub: string | null }>();
  for (const m of results) {                                    // bind an e-mail invitation to this identity
    if (m.sub === null) {
      await ctx.env.DB.prepare("UPDATE admins SET sub=? WHERE id=? AND sub IS NULL").bind(actor.sub, m.id).run();
      m.sub = actor.sub;
    }
  }
  return { actor, memberships: results };
}

async function member(ctx: Ctx, req: Request, need: Cap): Promise<AdminCtx> {
  const { actor, memberships } = await adminAuth(ctx, req);
  if (!memberships.length) throw new HttpError(403, "not_an_admin");
  const want = req.headers.get("x-obuntu-tenant");
  const m = want ? memberships.find((x) => x.tenant_id === want) : memberships.length === 1 ? memberships[0] : undefined;
  if (!m) throw new HttpError(want ? 403 : 400, want ? "not_an_admin" : "tenant_required", "send X-Obuntu-Tenant: <tenant id>");
  require_(m.role, need);
  return { actor, tenantId: m.tenant_id, role: m.role, label: actor.email || actor.sub };
}

export async function createTenant(ctx: Ctx, req: Request): Promise<Response> {
  if (ctx.env.ALLOW_SIGNUP !== "1") throw new HttpError(403, "signup_disabled", "ask the operator to create your tenant");
  const { actor } = await adminAuth(ctx, req);
  const b = await readJson(req, 8 * 1024);
  const name = str(b.name, "name", NAME_RE, 80);
  const mode = b.signing_mode === "byo" ? "byo" : "service";
  const jurisdiction = b.jurisdiction === undefined ? "global" : parseJurisdiction(b.jurisdiction);
  const dbBinding = validateDbBinding(ctx.env, b.db_binding);
  const id = randomId();
  let pub: string, priv: string | null = null;
  if (mode === "byo") {
    try { parseMinisignPub(String(b.signing_pubkey ?? "")); } catch (e) { throw new HttpError(400, "bad_field", `signing_pubkey: ${(e as Error).message}`); }
    pub = String(b.signing_pubkey).trim().split(/\r?\n/).filter((l) => !l.toLowerCase().startsWith("untrusted comment:"))[0].trim();
  } else {
    const k = await newSigningKey();
    pub = k.pubLine;
    priv = await wrapKey(ctx.env.MASTER_KEY, k.pkcs8, id);
  }
  await ctx.env.DB.prepare("INSERT INTO tenants (id, name, created_at, signing_mode, signing_pub, signing_priv, jurisdiction, db_binding) VALUES (?,?,?,?,?,?,?,?)")
    .bind(id, name, ctx.now, mode, pub, priv, jurisdiction, dbBinding).run();
  await ctx.env.DB.prepare("INSERT INTO admins (id, tenant_id, issuer, sub, email, role, created_at) VALUES (?,?,?,?,?,?,?)")
    .bind(randomId(), id, actor.issuer, actor.sub, actor.email, "owner", ctx.now).run();
  const db = await tenantDb(ctx, { id, name, created_at: ctx.now, signing_mode: mode, signing_pub: pub, rings: '{"standard":0}', jurisdiction, db_binding: dbBinding });
  await audit(ctx, id, actor.email || actor.sub, "tenant.create", `${name} (${jurisdiction}${dbBinding ? `, ${dbBinding}` : ""})`, db);
  return json({
    tenant_id: id, name, signing_mode: mode, signing_pubkey: pub, fingerprint: await minisignFingerprint(pub),
    jurisdiction, isolation: dbBinding ? "dedicated" : "shared", db_binding: dbBinding,
    location_hint: locationHintFor(jurisdiction) ?? null,
  }, 201);
}

export async function tenantInfo(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "tenant.read");
  const t = await loadTenant(ctx, a.tenantId);
  const { results: admins } = await ctx.env.DB.prepare("SELECT email, role FROM admins WHERE tenant_id=?").bind(a.tenantId).all();
  const jurisdiction = t.jurisdiction ?? "global";
  return json({
    tenant_id: t.id, name: t.name, signing_mode: t.signing_mode, signing_pubkey: t.signing_pub,
    fingerprint: await minisignFingerprint(t.signing_pub), rings: parseJsonCol(t.rings, {}),
    ring_gate: parseRingGate(t.ring_gate), admins, role: a.role,
    jurisdiction, isolation: t.db_binding ? "dedicated" : "shared", db_binding: t.db_binding ?? null,
    location_hint: locationHintFor(jurisdiction) ?? null,
  });
}

export async function patchTenant(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "tenant.manage");
  const b = await readJson(req, 4 * 1024);
  const t = await loadTenant(ctx, a.tenantId);
  let jurisdiction = t.jurisdiction ?? "global";
  let dbBinding = t.db_binding ?? null;
  if (b.jurisdiction !== undefined) jurisdiction = parseJurisdiction(b.jurisdiction);
  if (b.db_binding !== undefined) {
    const nextBinding = validateDbBinding(ctx.env, b.db_binding);
    if (nextBinding !== dbBinding) {
      const curDb = await tenantDb(ctx, t);
      const devs = await curDb.prepare("SELECT COUNT(*) AS n FROM devices WHERE tenant_id=?").bind(t.id).first<{ n: number }>();
      const pols = await curDb.prepare("SELECT COUNT(*) AS n FROM policies WHERE tenant_id=?").bind(t.id).first<{ n: number }>();
      if ((devs?.n ?? 0) > 0 || (pols?.n ?? 0) > 0)
        throw new HttpError(409, "tenant_not_empty", "database binding can only be changed before devices or policies exist");
      dbBinding = nextBinding;
    }
  }
  await ctx.env.DB.prepare("UPDATE tenants SET jurisdiction=?, db_binding=? WHERE id=?").bind(jurisdiction, dbBinding, t.id).run();
  const db = await tenantDb(ctx, { ...t, jurisdiction, db_binding: dbBinding });
  await audit(ctx, t.id, a.label, "tenant.update", `jurisdiction=${jurisdiction} isolation=${dbBinding ? "dedicated" : "shared"}`, db);
  return json({ jurisdiction, isolation: dbBinding ? "dedicated" : "shared", db_binding: dbBinding, location_hint: locationHintFor(jurisdiction) ?? null });
}

export async function setRings(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "rings.set");
  const b = await readJson(req, 4 * 1024);
  const t = await loadTenant(ctx, a.tenantId);
  if (b.rings === undefined && b.gate === undefined)
    throw new HttpError(400, "bad_field", "provide rings and/or gate");
  let clean: Record<string, number> = parseJsonCol(t.rings, { standard: 0 });
  if (b.rings !== undefined) {
    const rings = b.rings as Record<string, unknown>;
    if (!rings || typeof rings !== "object" || Array.isArray(rings) || Object.keys(rings).length > 10 || !("standard" in rings))
      throw new HttpError(400, "bad_field", "rings: up to 10 named rings, and 'standard' is required");
    clean = {};
    for (const [k, v] of Object.entries(rings)) {
      str(k, "ring name", RING_RE, 32);
      if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 720) throw new HttpError(400, "bad_field", "ring delay is 0-720 hours");
      clean[k] = v as number;
    }
  }
  const curGate = parseRingGate(t.ring_gate);
  const gate = b.gate !== undefined ? validateRingGate(b.gate, curGate) : curGate;
  await ctx.env.DB.prepare("UPDATE tenants SET rings=?, ring_gate=? WHERE id=?")
    .bind(JSON.stringify(clean), JSON.stringify(gate), a.tenantId).run();
  await audit(ctx, a.tenantId, a.label, "rings.set", JSON.stringify({ rings: clean, gate }));
  return json({ rings: clean, ring_gate: gate });
}

export async function addAdmin(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "admins.manage");
  const b = await readJson(req, 4 * 1024);
  const email = str(b.email, "email", /^[^\s@]{1,64}@[^\s@]{1,190}$/, 254).toLowerCase();
  const role = b.role === undefined ? "admin" : normaliseRole(b.role);
  if (!role) throw new HttpError(400, "bad_field", `role is one of ${ROLES.join(", ")}`);
  const issuer = typeof b.issuer === "string" && issuers(ctx.env).some((i) => i.issuer === b.issuer) ? b.issuer : a.actor.issuer;
  await ctx.env.DB.prepare("INSERT INTO admins (id, tenant_id, issuer, sub, email, role, created_at) VALUES (?,?,?,?,?,?,?)")
    .bind(randomId(), a.tenantId, issuer, null, email, role, ctx.now).run();
  await audit(ctx, a.tenantId, a.label, "admin.add", `${email} ${role}`);
  return json({ ok: true, note: "binds to the first sign-in of that e-mail from a trusted issuer" }, 201);
}

export async function createJoinCode(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "joincode.create");
  const b = await readJson(req, 4 * 1024);
  const ttl = b.ttl_minutes === undefined ? 60 : Number(b.ttl_minutes);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 1440) throw new HttpError(400, "bad_field", "ttl_minutes must be 1-1440");
  const t = await loadTenant(ctx, a.tenantId);
  const ring = b.ring === undefined ? "standard" : str(b.ring, "ring", RING_RE, 32);
  if (!(ring in parseJsonCol<Record<string, number>>(t.rings, {}))) throw new HttpError(400, "bad_field", "unknown ring");
  const groups = groupsOf(b.groups);
  const requireTpm = b.require_tpm === true ? 1 : 0;
  const code = newJoinCode();
  const expires = ctx.now + ttl * 60_000;
  await ctx.env.DB.prepare("INSERT INTO join_codes (code_hash, tenant_id, created_by, created_at, expires_at, ring, groups, require_tpm) VALUES (?,?,?,?,?,?,?,?)")
    .bind(await sha256hex(normaliseCode(code)), a.tenantId, a.label.slice(0, 120), ctx.now, expires, ring, JSON.stringify(groups), requireTpm).run();
  await audit(ctx, a.tenantId, a.label, "joincode.create", `ring ${ring}, ${ttl} min${requireTpm ? ", tpm2" : ""}`);
  return json({ code, expires_at: iso(expires), require_tpm: !!requireTpm, note: "shown once; valid for one device" }, 201);
}

function deviceView(r: Record<string, unknown>) {
  const ck = parseJsonCol<Record<string, unknown>>(r.last_checkin, {});
  return {
    id: r.id, hostname: r.hostname, ring: r.ring, groups: parseJsonCol(r.groups, []), status: r.status,
    key_type: r.key_type ?? "software", tpm_attested: !!r.tpm_attestation,
    identity_mode: r.identity_mode ?? "local", directory_realm: r.directory_realm ?? null,
    enrolled_at: iso(Number(r.enrolled_at)), last_seen: r.last_seen ? iso(Number(r.last_seen)) : null,
    os_version: ck.os_version ?? null, ce_status: ck.ce_status ?? "unknown", policy_serial: ck.policy_serial ?? null,
    updates_pending: ck.updates_pending ?? null, security_updates_pending: ck.security_updates_pending ?? null,
  };
}

export async function listDevices(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "devices.read");
  const { db } = await tenantDbById(ctx, a.tenantId);
  const u = new URL(req.url);
  const limit = Math.min(Math.max(Number(u.searchParams.get("limit") ?? 1000) || 1000, 1), 1000);
  const after = u.searchParams.get("after") ?? "";
  const statusFilter = u.searchParams.get("status");
  const ringFilter = u.searchParams.get("ring");

  const clauses = ["tenant_id=?"];
  const params: unknown[] = [a.tenantId];
  if (after) { clauses.push("hostname>?"); params.push(after); }
  if (statusFilter === "active" || statusFilter === "revoked") { clauses.push("status=?"); params.push(statusFilter); }
  if (ringFilter && RING_RE.test(ringFilter)) { clauses.push("ring=?"); params.push(ringFilter); }
  params.push(limit + 1);

  const { results } = await db.prepare(`SELECT * FROM devices WHERE ${clauses.join(" AND ")} ORDER BY hostname LIMIT ?`)
    .bind(...params).all<Record<string, unknown>>();
  const hasMore = results.length > limit;
  const page = hasMore ? results.slice(0, limit) : results;
  const nextCursor = hasMore ? String(page[page.length - 1].hostname) : null;
  return json({ devices: page.map(deviceView), next_cursor: nextCursor });
}

export async function getDevice(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "devices.read");
  const { db } = await tenantDbById(ctx, a.tenantId);
  const r = await db.prepare("SELECT * FROM devices WHERE id=? AND tenant_id=?").bind(id, a.tenantId).first();
  if (!r) throw new HttpError(404, "no_device");
  return json({ ...deviceView(r), checkin: parseJsonCol(r.last_checkin, null) });
}

export async function patchDevice(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "device.update");
  const b = await readJson(req, 4 * 1024);
  const { db } = await tenantDbById(ctx, a.tenantId);
  const d = await db.prepare("SELECT id FROM devices WHERE id=? AND tenant_id=?").bind(id, a.tenantId).first();
  if (!d) throw new HttpError(404, "no_device");
  if (b.ring !== undefined) {
    const ring = str(b.ring, "ring", RING_RE, 32);
    const t = await loadTenant(ctx, a.tenantId);
    if (!(ring in parseJsonCol<Record<string, number>>(t.rings, {}))) throw new HttpError(400, "bad_field", "unknown ring");
    await db.prepare("UPDATE devices SET ring=? WHERE id=? AND tenant_id=?").bind(ring, id, a.tenantId).run();
  }
  if (b.groups !== undefined)
    await db.prepare("UPDATE devices SET groups=? WHERE id=? AND tenant_id=?").bind(JSON.stringify(groupsOf(b.groups)), id, a.tenantId).run();
  await audit(ctx, a.tenantId, a.label, "device.update", id, db);
  return json({ ok: true });
}

export async function revokeDevice(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "device.revoke");
  const { db } = await tenantDbById(ctx, a.tenantId);
  const r = await db.prepare("UPDATE devices SET status='revoked' WHERE id=? AND tenant_id=?").bind(id, a.tenantId).run();
  if (!r.meta.changes) throw new HttpError(404, "no_device");
  await audit(ctx, a.tenantId, a.label, "device.revoke", id, db);
  return json({ ok: true });
}

export async function requestAction(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "device.lock");           // helpdesk may lock; wipe needs more (below)
  const b = await readJson(req, 1024);
  if (b.kind !== "lock" && b.kind !== "wipe_request") throw new HttpError(400, "bad_field", "kind is lock or wipe_request");
  if (b.kind === "wipe_request") require_(a.role, "device.wipe_request");
  const { db } = await tenantDbById(ctx, a.tenantId);
  const d = await db.prepare("SELECT id FROM devices WHERE id=? AND tenant_id=? AND status='active'").bind(id, a.tenantId).first();
  if (!d) throw new HttpError(404, "no_device");
  const aid = randomId();
  await db.prepare("INSERT INTO device_actions (id, tenant_id, device_id, kind, state, requested_by, requested_at, updated_at) VALUES (?,?,?,?,'queued',?,?,?)")
    .bind(aid, a.tenantId, id, b.kind, a.label.slice(0, 120), ctx.now, ctx.now).run();
  await audit(ctx, a.tenantId, a.label, `device.${b.kind}`, id, db);
  return json({ action_id: aid, state: "queued", note: "delivered at the device's next check-in" }, 201);
}

export async function listActions(ctx: Ctx, req: Request, deviceId?: string): Promise<Response> {
  const a = await member(ctx, req, "devices.read");
  const { db } = await tenantDbById(ctx, a.tenantId);
  const limit = Math.min(Math.max(Number(new URL(req.url).searchParams.get("limit") ?? (deviceId ? 100 : 200)) || 200, 1), 500);
  const sql = deviceId
    ? "SELECT a.*, d.hostname FROM device_actions a JOIN devices d ON d.id=a.device_id AND d.tenant_id=a.tenant_id WHERE a.tenant_id=? AND a.device_id=? ORDER BY a.requested_at DESC, a.rowid DESC LIMIT ?"
    : "SELECT a.*, d.hostname FROM device_actions a JOIN devices d ON d.id=a.device_id AND d.tenant_id=a.tenant_id WHERE a.tenant_id=? ORDER BY a.requested_at DESC, a.rowid DESC LIMIT ?";
  const stmt = deviceId ? db.prepare(sql).bind(a.tenantId, deviceId, limit) : db.prepare(sql).bind(a.tenantId, limit);
  const { results } = await stmt.all<Record<string, unknown>>();
  return json({
    actions: results.map((r) => ({
      id: r.id,
      device_id: r.device_id,
      hostname: r.hostname,
      kind: r.kind,
      state: r.state ?? (r.acked_at ? (r.kind === "lock" ? "completed" : "delivered") : "queued"),
      requested_by: r.requested_by,
      requested_at: iso(Number(r.requested_at)),
      acked_at: r.acked_at ? iso(Number(r.acked_at)) : null,
      updated_at: r.updated_at ? iso(Number(r.updated_at)) : null,
    })),
  });
}

export async function cancelAction(ctx: Ctx, req: Request, deviceId: string, actionId: string): Promise<Response> {
  const a = await member(ctx, req, "device.lock");
  const { db } = await tenantDbById(ctx, a.tenantId);
  const row = await db.prepare("SELECT kind, state FROM device_actions WHERE id=? AND device_id=? AND tenant_id=?")
    .bind(actionId, deviceId, a.tenantId).first<{ kind: string; state: string }>();
  if (!row) throw new HttpError(404, "no_action");
  if (row.kind === "wipe_request") require_(a.role, "device.wipe_request");
  if (row.state !== "queued" && row.state !== "delivered")
    throw new HttpError(409, "action_already_final", `cannot cancel an action in state ${row.state}`);
  await db.prepare("UPDATE device_actions SET state='cancelled', updated_at=? WHERE id=? AND device_id=? AND tenant_id=?")
    .bind(ctx.now, actionId, deviceId, a.tenantId).run();
  await audit(ctx, a.tenantId, a.label, `device.${row.kind}.cancel`, `${deviceId} (${actionId})`, db);
  return json({ ok: true, state: "cancelled" });
}

export async function publishPolicy(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "policy.publish");
  const b = await readJson(req, 1024 * 1024);
  const t = await loadTenant(ctx, a.tenantId);
  const r = "bundle" in b ? await publishByo(ctx, t, b, a.label) : await publishService(ctx, t, b, a.label);
  return json(r, 201);
}

export async function listPolicies(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "policy.read");
  const { db } = await tenantDbById(ctx, a.tenantId);
  const { results } = await db.prepare("SELECT serial, targets, created_at, expires_at, created_by, rollout_state FROM policies WHERE tenant_id=? ORDER BY serial DESC LIMIT 100").bind(a.tenantId).all();
  return json({ policies: results.map((p) => ({ serial: p.serial, targets: parseJsonCol(p.targets, []), created_at: iso(Number(p.created_at)), expires: iso(Number(p.expires_at)), created_by: p.created_by, rollout_state: p.rollout_state ?? "auto" })) });
}

export async function getPolicy(ctx: Ctx, req: Request, serial: number): Promise<Response> {
  const a = await member(ctx, req, "policy.read");
  const { db } = await tenantDbById(ctx, a.tenantId);
  const p = await db.prepare("SELECT serial, body, signature, rollout_state FROM policies WHERE tenant_id=? AND serial=?").bind(a.tenantId, serial).first();
  if (!p) throw new HttpError(404, "no_policy");
  return json({ serial: p.serial, bundle: p.body, signature: p.signature, rollout_state: p.rollout_state ?? "auto" });
}

export async function getPolicyRollout(ctx: Ctx, req: Request, serial: number): Promise<Response> {
  const a = await member(ctx, req, "policy.read");
  if (!Number.isInteger(serial) || serial < 1) throw new HttpError(400, "bad_field", "serial");
  const t = await loadTenant(ctx, a.tenantId);
  return json(await policyRolloutReport(ctx, t, serial));
}

export async function postPolicyRollout(ctx: Ctx, req: Request, serial: number): Promise<Response> {
  const a = await member(ctx, req, "policy.publish");
  if (!Number.isInteger(serial) || serial < 1) throw new HttpError(400, "bad_field", "serial");
  const b = await readJson(req, 1024);
  const t = await loadTenant(ctx, a.tenantId);
  return json(await setPolicyRolloutState(ctx, t, serial, b.action, a.label));
}

export async function compliance(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "compliance.read");
  const url = new URL(req.url);
  const stale = Math.min(Math.max(Number(url.searchParams.get("stale_hours") ?? 48), 1), 720);
  const rep = await complianceReport(ctx, a.tenantId, stale);
  if (url.searchParams.get("format") === "csv")
    return new Response(toCsv(rep), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=\"obuntu-compliance.csv\"", "cache-control": "no-store" } });
  return json(rep);
}

export async function archiveCompliance(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "compliance.archive");
  const b = await readJson(req, 16 * 1024);
  const wantAsync = b.async === true || new URL(req.url).searchParams.get("async") === "1";
  if (wantAsync && ctx.env.EVENTS_QUEUE) {
    const { async: _a, ...params } = b;
    void _a;
    const job: SnapshotJob = { kind: "compliance_snapshot", tenant_id: a.tenantId, actor: a.label, params };
    await ctx.env.EVENTS_QUEUE.send(job);
    return json({ queued: true, note: "snapshot queued for background archival" }, 202);
  }
  return json(await createArchive(ctx, a.tenantId, a.label, b), 201);
}

export async function listComplianceArchives(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "compliance.read");
  return json(await listArchives(ctx, a.tenantId));
}

export async function getComplianceArchive(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "compliance.read");
  const got = await getArchive(ctx, a.tenantId, id);
  const part = new URL(req.url).searchParams.get("part");
  if (part === "signature") {
    if (!got.signature) throw new HttpError(404, "unsigned_archive", "this archive does not have a signature yet");
    return new Response(got.signature, {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="obuntu-evidence-${id}.json.minisig"`,
        "cache-control": "no-store",
      },
    });
  }
  if (part === "report") {
    return new Response(got.raw, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="obuntu-evidence-${id}.json"`,
        "x-obuntu-sha256": got.meta.sha256,
        "cache-control": "no-store",
      },
    });
  }
  return json({
    ...got.meta,
    signature: got.signature,
    signing_pubkey: got.signing_pubkey,
    fingerprint: got.fingerprint,
    report: JSON.parse(got.raw),
  });
}

export async function signComplianceArchive(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "compliance.archive");
  const b = await readJson(req, 16 * 1024);
  return json(await signByoArchive(ctx, a.tenantId, id, a.label, b.signature));
}

export async function deleteComplianceArchive(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "compliance.archive");
  return json(await deleteArchive(ctx, a.tenantId, id, a.label));
}

export async function createSiemWebhook(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "webhooks.manage");
  const b = await readJson(req, 8 * 1024);
  const res = await createWebhook(ctx, a.tenantId, b);
  await audit(ctx, a.tenantId, a.label, "webhook.create", `${res.id} ${res.url}`);
  return json(res, 201);
}

export async function listSiemWebhooks(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "webhooks.read");
  return json(await listWebhooks(ctx, a.tenantId));
}

export async function patchSiemWebhook(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "webhooks.manage");
  const b = await readJson(req, 8 * 1024);
  const res = await patchWebhook(ctx, a.tenantId, id, b);
  await audit(ctx, a.tenantId, a.label, "webhook.update", id);
  return json(res);
}

export async function deleteSiemWebhook(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "webhooks.manage");
  const res = await deleteWebhook(ctx, a.tenantId, id);
  await audit(ctx, a.tenantId, a.label, "webhook.delete", id);
  return json(res);
}

export async function testSiemWebhook(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "webhooks.manage");
  const res = await testWebhook(ctx, a.tenantId, id, a.label);
  await audit(ctx, a.tenantId, a.label, "webhook.test", `${id} status=${res.status}`);
  return json(res);
}

export async function auditLog(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "audit.read");
  const { db } = await tenantDbById(ctx, a.tenantId);
  const u = new URL(req.url);
  const limit = Math.min(Math.max(Number(u.searchParams.get("limit") ?? 200) || 200, 1), 500);
  const before = Number(u.searchParams.get("before") ?? 0);
  const { results } = before > 0
    ? await db.prepare("SELECT id, at, actor, action, detail FROM audit WHERE tenant_id=? AND id<? ORDER BY id DESC LIMIT ?").bind(a.tenantId, before, limit + 1).all<Record<string, unknown>>()
    : await db.prepare("SELECT id, at, actor, action, detail FROM audit WHERE tenant_id=? ORDER BY id DESC LIMIT ?").bind(a.tenantId, limit + 1).all<Record<string, unknown>>();
  const hasMore = results.length > limit;
  const page = hasMore ? results.slice(0, limit) : results;
  const nextCursor = hasMore ? Number(page[page.length - 1].id) : null;
  return json({ events: page.map((e) => ({ ...e, at: iso(Number(e.at)) })), next_cursor: nextCursor });
}

export async function listAdmins(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "admins.read");
  const { results } = await ctx.env.DB.prepare("SELECT id, email, role, sub IS NOT NULL AS bound, scim_user_id FROM admins WHERE tenant_id=? ORDER BY email").bind(a.tenantId).all();
  return json({ admins: results.map((r) => ({ id: r.id, email: r.email, role: r.role, signed_in: !!r.bound, scim_managed: !!r.scim_user_id })), roles: matrix(), you: a.role });
}

export async function listTenantGroups(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "devices.read");
  return json(await listGroups(ctx, a.tenantId));
}

export async function createTenantScimToken(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "admins.manage");
  const b = await readJson(req, 4 * 1024);
  return json(await createScimToken(ctx, a.tenantId, a.actor.issuer, a.label, b), 201);
}

export async function listTenantScimTokens(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "admins.manage");
  return json(await listScimTokens(ctx, a.tenantId));
}

export async function deleteTenantScimToken(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "admins.manage");
  return json(await revokeScimToken(ctx, a.tenantId, id, a.label));
}

export async function setAdminRole(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "admins.manage");
  const b = await readJson(req, 1024);
  const role = normaliseRole(b.role);
  if (!role) throw new HttpError(400, "bad_field", `role is one of ${ROLES.join(", ")}`);
  const cur = await ctx.env.DB.prepare("SELECT role FROM admins WHERE id=? AND tenant_id=?").bind(id, a.tenantId).first<{ role: Role }>();
  if (!cur) throw new HttpError(404, "no_admin");
  if (cur.role === "owner" && role !== "owner") await lastOwnerGuard(ctx, a.tenantId, id);
  await ctx.env.DB.prepare("UPDATE admins SET role=? WHERE id=? AND tenant_id=?").bind(role, id, a.tenantId).run();
  await audit(ctx, a.tenantId, a.label, "admin.role", `${id} ${cur.role}->${role}`);
  return json({ ok: true });
}

export async function removeAdmin(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "admins.manage");
  const cur = await ctx.env.DB.prepare("SELECT role FROM admins WHERE id=? AND tenant_id=?").bind(id, a.tenantId).first<{ role: Role }>();
  if (!cur) throw new HttpError(404, "no_admin");
  if (cur.role === "owner") await lastOwnerGuard(ctx, a.tenantId, id);
  await ctx.env.DB.prepare("DELETE FROM admins WHERE id=? AND tenant_id=?").bind(id, a.tenantId).run();
  await audit(ctx, a.tenantId, a.label, "admin.remove", id);
  return json({ ok: true });
}

async function lastOwnerGuard(ctx: Ctx, tenantId: string, id: string) {
  const o = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM admins WHERE tenant_id=? AND role='owner' AND id<>?").bind(tenantId, id).first<{ n: number }>();
  if (!o || o.n < 1) throw new HttpError(409, "last_owner", "a tenant must keep at least one owner");
}

export async function createTenantInvite(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "admins.manage");
  const b = await readJson(req, 4 * 1024);
  return json(await createInvite(ctx, a.tenantId, a.label, b), 201);
}

export async function listTenantInvites(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "admins.manage");
  return json(await listInvites(ctx, a.tenantId));
}

export async function deleteTenantInvite(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await member(ctx, req, "admins.manage");
  return json(await revokeInvite(ctx, a.tenantId, a.label, id));
}

export async function getPlan(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "tenant.read");
  return json(await getTenantPlan(ctx, a.tenantId));
}

export async function patchPlan(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "tenant.manage");
  const b = await readJson(req, 4 * 1024);
  return json(await patchTenantPlan(ctx, a.tenantId, a.label, b));
}

export async function createBillingCheckout(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "tenant.manage");
  const b = await readJson(req, 4 * 1024);
  return json(await createCheckoutSession(ctx, a.tenantId, a.label, b), 201);
}

export async function gdprExport(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "tenant.manage");
  return json(await exportTenantData(ctx, a.tenantId, a.label));
}

export async function gdprErase(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "tenant.manage");
  const b = await readJson(req, 4 * 1024);
  return json(await eraseTenantData(ctx, a.tenantId, a.label, String(b.confirm ?? "")));
}

export async function pqBackup(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "tenant.manage");
  const b: Record<string, unknown> = await readJson(req, 16 * 1024).catch(() => ({}));
  const kemPub = typeof b.recipient_kem_pubkey === "string" && b.recipient_kem_pubkey.trim() ? b.recipient_kem_pubkey.trim() : undefined;
  return json(await createPqBackup(ctx, a.tenantId, a.label, kemPub), 201);
}

export async function grantSupport(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "tenant.manage");
  const b: Record<string, unknown> = await readJson(req, 1024).catch(() => ({}));
  return json(await grantSupportAccess(ctx, a.tenantId, a.label, b.hours === undefined ? 24 : Number(b.hours)));
}

export async function revokeSupport(ctx: Ctx, req: Request): Promise<Response> {
  const a = await member(ctx, req, "tenant.manage");
  return json(await revokeSupportAccess(ctx, a.tenantId, a.label));
}
