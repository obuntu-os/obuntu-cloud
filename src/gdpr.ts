// GDPR Compliance (Art. 15/20 Export, Art. 17 Erasure with crypto-shredding, Art. 32 Consent-Gated Support)
// and Pure Post-Quantum Encrypted Backups (ML-KEM-768 + AES-256-GCM + ML-DSA-65 signature).
import { sha256hex, utf8 } from "./crypto.ts";
import { DEPLOY_TABLES } from "./deploy.ts";
import { ensureTenantPqKey, PQ_ENC_ALG, PQ_SIG_ALG, pqEncrypt, pqKemKeygen, pqSign } from "./pq.ts";
import { tenantDbById } from "./tenancy.ts";
import { HttpError, type Ctx } from "./types.ts";
import { audit, iso } from "./util.ts";

export async function exportTenantData(ctx: Ctx, tenantId: string, actorLabel: string) {
  const { db, tenant } = await tenantDbById(ctx, tenantId);
  const pq = await ensureTenantPqKey(ctx, tenantId);
  const [admins, devices, policies, archives, webhooks, invites, usage, auditRows, servers, apps] = await Promise.all([
    ctx.env.DB.prepare("SELECT id, issuer, email, role, created_at FROM admins WHERE tenant_id=?").bind(tenantId).all(),
    db.prepare("SELECT id, hostname, ring, groups, status, key_type, identity_mode, directory_realm, enrolled_at, last_seen FROM devices WHERE tenant_id=?").bind(tenantId).all(),
    db.prepare("SELECT serial, targets, created_at, expires_at, created_by FROM policies WHERE tenant_id=? ORDER BY serial DESC").bind(tenantId).all(),
    db.prepare("SELECT id, label, sha256, created_at, retain_until, locked FROM evidence_archives WHERE tenant_id=?").bind(tenantId).all(),
    ctx.env.DB.prepare("SELECT id, name, url, events, enabled, created_at FROM webhooks WHERE tenant_id=?").bind(tenantId).all(),
    ctx.env.DB.prepare("SELECT id, email, role, created_at, expires_at, accepted_at FROM invites WHERE tenant_id=?").bind(tenantId).all(),
    ctx.env.DB.prepare("SELECT month, checkins, webhook_deliveries, archive_bytes FROM tenant_usage WHERE tenant_id=?").bind(tenantId).all(),
    db.prepare("SELECT at, actor, action, detail FROM audit WHERE tenant_id=? ORDER BY at DESC LIMIT 1000").bind(tenantId).all(),
    db.prepare("SELECT id, name, domain, facts, created_by, created_at, last_seen FROM deploy_servers WHERE tenant_id=?").bind(tenantId).all(),
    db.prepare("SELECT id, kind, name, slug, config, state, created_at, deployed_at FROM deploy_resources WHERE tenant_id=?").bind(tenantId).all(),
  ]);
  const payload = {
    schema: "obuntu-gdpr-export/1",
    exported_at: iso(ctx.now),
    tenant: { id: tenant.id, name: tenant.name, jurisdiction: tenant.jurisdiction ?? "global", pq_signing_alg: PQ_SIG_ALG, pq_public_key: pq.pubB64 },
    admins: admins.results,
    devices: devices.results,
    policies: policies.results,
    compliance_archives: archives.results,
    webhooks: webhooks.results,
    invites: invites.results,
    usage: usage.results,
    audit: auditRows.results,
    servers: servers.results,
    apps: apps.results,
  };
  const body = JSON.stringify(payload, null, 2);
  const sig = pqSign(pq.privBytes, utf8(body));
  await audit(ctx, tenantId, actorLabel, "gdpr.export", `sha256:${(await sha256hex(body)).slice(0, 16)}`, db);
  return { payload, pq_algorithm: PQ_SIG_ALG, pq_public_key: pq.pubB64, pq_signature: sig };
}

export async function createPqBackup(ctx: Ctx, tenantId: string, actorLabel: string, recipientKemPubB64?: string) {
  const { payload } = await exportTenantData(ctx, tenantId, actorLabel);
  const pq = await ensureTenantPqKey(ctx, tenantId);
  const ephemeral = recipientKemPubB64 ? null : pqKemKeygen();
  const kemPub = recipientKemPubB64 || ephemeral!.pubB64;
  const plain = utf8(JSON.stringify(payload));
  const envelope = await pqEncrypt(kemPub, plain);
  const envelopeJson = JSON.stringify(envelope);
  const signature = pqSign(pq.privBytes, utf8(envelopeJson));
  const sha256 = await sha256hex(envelopeJson);
  await audit(ctx, tenantId, actorLabel, "backup.pq.create", `${PQ_ENC_ALG} sha256:${sha256.slice(0, 16)}`);
  return {
    created_at: iso(ctx.now),
    encryption_alg: PQ_ENC_ALG,
    signature_alg: PQ_SIG_ALG,
    sha256,
    pq_public_key: pq.pubB64,
    pq_signature: signature,
    envelope,
    ...(ephemeral ? { one_time_recovery_secret: ephemeral.secretB64 } : {}),
  };
}

export async function grantSupportAccess(ctx: Ctx, tenantId: string, actorLabel: string, hours = 24) {
  if (!Number.isInteger(hours) || hours < 1 || hours > 72)
    throw new HttpError(400, "bad_field", "hours must be 1..72");
  const until = ctx.now + hours * 3_600_000;
  await ctx.env.DB.prepare("UPDATE tenants SET support_grant_until=?, support_grant_by=? WHERE id=?")
    .bind(until, actorLabel, tenantId).run();
  await audit(ctx, tenantId, actorLabel, "support.grant", `until ${iso(until)}`);
  return { granted: true, until: iso(until), granted_by: actorLabel };
}

export async function revokeSupportAccess(ctx: Ctx, tenantId: string, actorLabel: string) {
  await ctx.env.DB.prepare("UPDATE tenants SET support_grant_until=NULL, support_grant_by=NULL WHERE id=?")
    .bind(tenantId).run();
  await audit(ctx, tenantId, actorLabel, "support.revoke", "revoked by owner");
  return { granted: false };
}

export async function eraseTenantData(ctx: Ctx, tenantId: string, actorLabel: string, confirmName: string) {
  const { db, tenant } = await tenantDbById(ctx, tenantId);
  if (confirmName.trim() !== tenant.name.trim())
    throw new HttpError(400, "confirm_mismatch", "Type the exact organisation name to confirm GDPR erasure.");

  // Delete R2 compliance archive objects if R2 bucket is bound
  if (ctx.env.EVIDENCE_BUCKET) {
    const { results: arcs } = await db.prepare("SELECT r2_key FROM evidence_archives WHERE tenant_id=? AND r2_key IS NOT NULL")
      .bind(tenantId).all<{ r2_key: string }>();
    const keys = arcs.flatMap((a) => [a.r2_key, `${a.r2_key}.minisig`]);
    if (keys.length) await ctx.env.EVIDENCE_BUCKET.delete(keys);
  }

  // Crypto-shred wrapped signing keys before deleting all tenant records
  await ctx.env.DB.prepare("UPDATE tenants SET signing_priv=NULL, pq_priv=NULL WHERE id=?").bind(tenantId).run();
  await db.prepare("DELETE FROM device_actions WHERE device_id IN (SELECT id FROM devices WHERE tenant_id=?)").bind(tenantId).run();
  await db.prepare("DELETE FROM nonces WHERE device_id IN (SELECT id FROM devices WHERE tenant_id=?)").bind(tenantId).run();
  for (const t of ["devices", "policies", "evidence_archives", "audit", ...DEPLOY_TABLES]) {
    await db.prepare(`DELETE FROM ${t} WHERE tenant_id=?`).bind(tenantId).run();
  }
  await ctx.env.DB.prepare("DELETE FROM scim_group_members WHERE group_id IN (SELECT id FROM scim_groups WHERE tenant_id=?)").bind(tenantId).run();
  for (const t of [
    "device_routes", "join_codes", "admins", "invites", "webhooks",
    "scim_tokens", "scim_users", "scim_groups", "tenant_usage",
  ]) {
    await ctx.env.DB.prepare(`DELETE FROM ${t} WHERE tenant_id=?`).bind(tenantId).run();
  }
  await ctx.env.DB.prepare("DELETE FROM tenants WHERE id=?").bind(tenantId).run();
  return { erased: true, tenant_id: tenantId, erased_at: iso(ctx.now), crypto_shredded: true };
}
