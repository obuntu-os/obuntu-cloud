// Signed compliance evidence archive: stores point-in-time Cyber Essentials Plus evidence snapshots
// in Cloudflare R2 (`env.EVIDENCE_BUCKET`, falling back to the tenant's D1 / SQLite DB when unbound),
// signs the exact JSON bytes with the tenant's minisign key, enforces optional retention locks, and
// prunes expired snapshots on the scheduled cron trigger.
import { complianceReport } from "./compliance.ts";
import { minisignFingerprint, minisignSign, minisignVerify, randomId, sha256hex, unwrapKey, utf8 } from "./crypto.ts";
import { loadTenant, type Tenant } from "./policy.ts";
import { tenantDb } from "./tenancy.ts";
import { HttpError, type Ctx, type D1Like } from "./types.ts";
import { audit, iso, NAME_RE, parseJsonCol, str } from "./util.ts";

const DAY = 86_400_000;

interface ArchiveRow {
  id: string;
  tenant_id: string;
  label: string;
  created_at: number;
  created_by: string;
  retention_days: number;
  retain_until: number;
  locked: number;
  storage: "r2" | "db";
  r2_key: string | null;
  sha256: string;
  signature: string | null;
  summary: string;
  body: string | null;
}

function archiveView(r: ArchiveRow) {
  return {
    id: r.id,
    label: r.label,
    created_at: iso(Number(r.created_at)),
    created_by: r.created_by,
    retention_days: Number(r.retention_days),
    retain_until: iso(Number(r.retain_until)),
    locked: !!r.locked,
    storage: r.storage,
    sha256: r.sha256,
    signed: !!r.signature,
    summary: parseJsonCol(r.summary, {}),
  };
}

export async function createArchive(ctx: Ctx, tenantId: string, actorLabel: string, b: Record<string, unknown>) {
  const days = b.retention_days === undefined ? 365 : Number(b.retention_days);
  if (!Number.isInteger(days) || days < 1 || days > 2555)
    throw new HttpError(400, "bad_field", "retention_days must be 1-2555 (up to 7 years)");
  const stale = b.stale_hours === undefined ? 48 : Number(b.stale_hours);
  if (!Number.isInteger(stale) || stale < 1 || stale > 720)
    throw new HttpError(400, "bad_field", "stale_hours must be 1-720");
  const label = b.label === undefined || b.label === "" ? "" : str(b.label, "label", NAME_RE, 80);
  const locked = b.locked === true ? 1 : 0;

  const t = await loadTenant(ctx, tenantId);
  const db = await tenantDb(ctx, t);
  const id = randomId();
  const rep = await complianceReport(ctx, tenantId, stale);
  const reportObj = { archive_id: id, tenant_id: tenantId, label, ...rep };
  const text = JSON.stringify(reportObj);
  const sha = await sha256hex(text);
  const retainUntil = ctx.now + days * DAY;

  let sig: string | null = null;
  if (t.signing_mode === "service" && t.signing_priv) {
    const priv = await unwrapKey(ctx.env.MASTER_KEY, t.signing_priv, t.id);
    sig = await minisignSign(priv, t.signing_pub, utf8(text), `obuntu-evidence tenant=${t.id} archive=${id} sha256=${sha}`);
  } else if (typeof b.signature === "string" && b.signature.trim()) {
    try { await minisignVerify(utf8(text), b.signature, t.signing_pub); }
    catch (e) { throw new HttpError(400, "bad_signature", (e as Error).message); }
    sig = b.signature;
  }

  let storage: "r2" | "db" = "db";
  let r2Key: string | null = null;
  let inlineBody: string | null = text;
  if (ctx.env.EVIDENCE_BUCKET) {
    storage = "r2";
    r2Key = `${tenantId}/evidence/${id}.json`;
    inlineBody = null;
    await ctx.env.EVIDENCE_BUCKET.put(r2Key, text, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: { tenant_id: tenantId, archive_id: id, sha256: sha, retain_until: iso(retainUntil) },
    });
    if (sig) {
      await ctx.env.EVIDENCE_BUCKET.put(`${r2Key}.minisig`, sig, {
        httpMetadata: { contentType: "text/plain; charset=utf-8" },
        customMetadata: { tenant_id: tenantId, archive_id: id, sha256: sha },
      });
    }
  }

  await db.prepare(
    "INSERT INTO evidence_archives (id, tenant_id, label, created_at, created_by, retention_days, retain_until, locked, storage, r2_key, sha256, signature, summary, body) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).bind(id, tenantId, label, ctx.now, actorLabel.slice(0, 120), days, retainUntil, locked, storage, r2Key, sha, sig, JSON.stringify(rep.summary), inlineBody).run();
  await audit(ctx, tenantId, actorLabel, "compliance.archive", `${id} (${days}d, ${storage}${locked ? ", locked" : ""})`, db);

  return {
    id, label, created_at: iso(ctx.now), retain_until: iso(retainUntil), retention_days: days,
    locked: !!locked, storage, sha256: sha, signed: !!sig, summary: rep.summary,
  };
}

export async function listArchives(ctx: Ctx, tenantId: string) {
  const t = await loadTenant(ctx, tenantId);
  const db = await tenantDb(ctx, t);
  const { results } = await db.prepare(
    "SELECT id, tenant_id, label, created_at, created_by, retention_days, retain_until, locked, storage, r2_key, sha256, signature, summary FROM evidence_archives WHERE tenant_id=? ORDER BY created_at DESC LIMIT 200",
  ).bind(tenantId).all<ArchiveRow>();
  return { archives: results.map(archiveView) };
}

async function readReportBytes(ctx: Ctx, row: ArchiveRow): Promise<string> {
  if (row.storage === "r2" && row.r2_key) {
    if (!ctx.env.EVIDENCE_BUCKET) throw new HttpError(503, "archive_bucket_unavailable");
    const obj = await ctx.env.EVIDENCE_BUCKET.get(row.r2_key);
    if (!obj) throw new HttpError(404, "archive_payload_missing");
    const text = await obj.text();
    if ((await sha256hex(text)) !== row.sha256) throw new HttpError(500, "archive_integrity_error");
    return text;
  }
  if (typeof row.body !== "string") throw new HttpError(404, "archive_payload_missing");
  if ((await sha256hex(row.body)) !== row.sha256) throw new HttpError(500, "archive_integrity_error");
  return row.body;
}

export async function getArchive(ctx: Ctx, tenantId: string, id: string) {
  const t = await loadTenant(ctx, tenantId);
  const db = await tenantDb(ctx, t);
  const row = await db.prepare("SELECT * FROM evidence_archives WHERE id=? AND tenant_id=?").bind(id, tenantId).first<ArchiveRow>();
  if (!row) throw new HttpError(404, "no_archive");
  const raw = await readReportBytes(ctx, row);
  return {
    meta: archiveView(row),
    raw,
    signature: row.signature,
    signing_pubkey: t.signing_pub,
    fingerprint: await minisignFingerprint(t.signing_pub),
  };
}

export async function signByoArchive(ctx: Ctx, tenantId: string, id: string, actorLabel: string, signature: unknown) {
  if (typeof signature !== "string" || !signature.trim())
    throw new HttpError(400, "bad_field", "signature (minisign text) is required");
  const t = await loadTenant(ctx, tenantId);
  const db = await tenantDb(ctx, t);
  const row = await db.prepare("SELECT * FROM evidence_archives WHERE id=? AND tenant_id=?").bind(id, tenantId).first<ArchiveRow>();
  if (!row) throw new HttpError(404, "no_archive");
  const raw = await readReportBytes(ctx, row);
  try { await minisignVerify(utf8(raw), signature, t.signing_pub); }
  catch (e) { throw new HttpError(400, "bad_signature", (e as Error).message); }
  await db.prepare("UPDATE evidence_archives SET signature=? WHERE id=? AND tenant_id=?").bind(signature, id, tenantId).run();
  if (row.storage === "r2" && row.r2_key && ctx.env.EVIDENCE_BUCKET) {
    await ctx.env.EVIDENCE_BUCKET.put(`${row.r2_key}.minisig`, signature, {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
      customMetadata: { tenant_id: tenantId, archive_id: id, sha256: row.sha256 },
    });
  }
  await audit(ctx, tenantId, actorLabel, "compliance.archive.sign", id, db);
  return { ok: true, id, signed: true };
}

async function removeArchiveObject(ctx: Ctx, db: D1Like, row: ArchiveRow): Promise<void> {
  if (row.storage === "r2" && row.r2_key && ctx.env.EVIDENCE_BUCKET) {
    await ctx.env.EVIDENCE_BUCKET.delete([row.r2_key, `${row.r2_key}.minisig`]);
  }
  await db.prepare("DELETE FROM evidence_archives WHERE id=? AND tenant_id=?").bind(row.id, row.tenant_id).run();
}

export async function deleteArchive(ctx: Ctx, tenantId: string, id: string, actorLabel: string) {
  const t = await loadTenant(ctx, tenantId);
  const db = await tenantDb(ctx, t);
  const row = await db.prepare("SELECT * FROM evidence_archives WHERE id=? AND tenant_id=?").bind(id, tenantId).first<ArchiveRow>();
  if (!row) throw new HttpError(404, "no_archive");
  if (row.locked && Number(row.retain_until) > ctx.now)
    throw new HttpError(409, "retention_locked", `this evidence archive is locked until ${iso(Number(row.retain_until))}`);
  await removeArchiveObject(ctx, db, row);
  await audit(ctx, tenantId, actorLabel, "compliance.archive.delete", id, db);
  return { ok: true };
}

/** Cron: prune archived evidence snapshots whose `retain_until` retention window has elapsed. */
export async function pruneExpiredArchives(ctx: Ctx): Promise<number> {
  const { results: tenants } = await ctx.env.DB.prepare("SELECT * FROM tenants").all<Tenant>();
  let pruned = 0;
  for (const t of tenants) {
    const db = await tenantDb(ctx, t);
    const { results: expired } = await db.prepare(
      "SELECT * FROM evidence_archives WHERE tenant_id=? AND retain_until<=? LIMIT 200",
    ).bind(t.id, ctx.now).all<ArchiveRow>();
    for (const row of expired) {
      await removeArchiveObject(ctx, db, row);
      await audit(ctx, t.id, "system:retention", "compliance.archive.expire", row.id, db);
      pruned++;
    }
  }
  return pruned;
}
