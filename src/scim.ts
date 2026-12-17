// SCIM 2.0 (RFC 7643 / 7644) provisioning for Obuntu Cloud:
//   * Authenticates Entra ID / Okta / Google Workspace / Samba AD connectors via hashed per-tenant
//     bearer tokens (`Authorization: Bearer scim_...`).
//   * Synchronises computer/policy target groups (`scim_groups` -> `GET /v1/groups`) and reconciles
//     console administrators (`admins`) from role-mapped SCIM groups (`Obuntu Console Owners` /
//     `Domain Admins`, `Obuntu Console Admins`, `Obuntu Console Helpdesk`, `Obuntu Console Auditors`).
//   * Deprovisioning a SCIM user (`active: false` or `DELETE`) immediately revokes their `admins`
//     seat and terminates any live browser sessions, while refusing to strip a tenant's last owner.
import { hex, randomBytes, randomId, sha256hex } from "./crypto.ts";
import { issuers } from "./oidc.ts";
import { normaliseRole } from "./roles.ts";
import { tenantDbById } from "./tenancy.ts";
import { HttpError, type Ctx, type Role } from "./types.ts";
import { audit, iso, NAME_RE, parseJsonCol, readJson, str } from "./util.ts";

const DAY = 86_400_000;
const SCIM_JSON = "application/scim+json; charset=utf-8";
const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
const ROLE_ORDER: Role[] = ["owner", "admin", "helpdesk", "auditor"];

const DEFAULT_ROLE_GROUPS: Record<string, Role> = {
  "domain admins": "owner",
  "obuntu console owners": "owner",
  "obuntu console admins": "admin",
  "obuntu admins": "admin",
  "obuntu console helpdesk": "helpdesk",
  "obuntu helpdesk": "helpdesk",
  "obuntu console auditors": "auditor",
};

function scimRes(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": SCIM_JSON, "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

function scimErr(status: number, detail: string, scimType?: string): Response {
  return scimRes({ schemas: [ERROR_SCHEMA], status: String(status), ...(scimType ? { scimType } : {}), detail }, status);
}

export function slugifyGroup(displayName: string): string {
  const s = displayName.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return s || "group";
}

function inferMappedRole(displayName: string, explicit?: unknown): Role | null {
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    const r = normaliseRole(explicit);
    if (!r) throw new HttpError(400, "bad_field", "invalid role mapping");
    return r;
  }
  return DEFAULT_ROLE_GROUPS[displayName.trim().toLowerCase()] ?? null;
}

// ---- Admin API: SCIM tokens & synced groups ----

export async function createScimToken(ctx: Ctx, tenantId: string, defaultIssuer: string, actorLabel: string, b: Record<string, unknown>) {
  const days = b.ttl_days === undefined ? 365 : Number(b.ttl_days);
  if (!Number.isInteger(days) || days < 1 || days > 730)
    throw new HttpError(400, "bad_field", "ttl_days must be 1-730");
  const label = b.label === undefined || b.label === "" ? "SCIM connector" : str(b.label, "label", NAME_RE, 80);
  const configuredIssuers = issuers(ctx.env);
  const issuer = typeof b.issuer === "string" && configuredIssuers.some((i) => i.issuer === b.issuer)
    ? b.issuer
    : defaultIssuer;
  const id = randomId();
  const rawToken = `scim_${hex(randomBytes(24))}`;
  const tokenHash = await sha256hex(rawToken);
  const expiresAt = ctx.now + days * DAY;
  await ctx.env.DB.prepare(
    "INSERT INTO scim_tokens (id, tenant_id, label, token_hash, issuer, created_at, expires_at) VALUES (?,?,?,?,?,?,?)",
  ).bind(id, tenantId, label, tokenHash, issuer, ctx.now, expiresAt).run();
  await audit(ctx, tenantId, actorLabel, "scim.token.create", `${id} (${label})`);
  return { id, label, issuer, token: rawToken, expires_at: iso(expiresAt), note: "shown once; store in your identity provider's SCIM connector" };
}

export async function listScimTokens(ctx: Ctx, tenantId: string) {
  const { results } = await ctx.env.DB.prepare(
    "SELECT id, label, issuer, created_at, expires_at, last_used_at FROM scim_tokens WHERE tenant_id=? ORDER BY created_at DESC",
  ).bind(tenantId).all<Record<string, unknown>>();
  return {
    tokens: results.map((r) => ({
      id: r.id,
      label: r.label,
      issuer: r.issuer,
      created_at: iso(Number(r.created_at)),
      expires_at: iso(Number(r.expires_at)),
      expired: Number(r.expires_at) <= ctx.now,
      last_used_at: r.last_used_at ? iso(Number(r.last_used_at)) : null,
    })),
  };
}

export async function revokeScimToken(ctx: Ctx, tenantId: string, id: string, actorLabel: string) {
  const r = await ctx.env.DB.prepare("DELETE FROM scim_tokens WHERE id=? AND tenant_id=?").bind(id, tenantId).run();
  if (!r.meta.changes) throw new HttpError(404, "no_scim_token");
  await audit(ctx, tenantId, actorLabel, "scim.token.revoke", id);
  return { ok: true };
}

export async function listGroups(ctx: Ctx, tenantId: string) {
  const { db } = await tenantDbById(ctx, tenantId);
  const { results: devs } = await db.prepare("SELECT hostname, groups FROM devices WHERE tenant_id=? AND status='active' LIMIT 5000")
    .bind(tenantId).all<{ hostname: string; groups: string }>();
  const { results: synced } = await ctx.env.DB.prepare(
    "SELECT g.id, g.display_name, g.slug, g.mapped_role, (SELECT COUNT(*) FROM scim_group_members m WHERE m.tenant_id=g.tenant_id AND m.group_id=g.id) AS member_count FROM scim_groups g WHERE g.tenant_id=? ORDER BY g.slug",
  ).bind(tenantId).all<{ id: string; display_name: string; slug: string; mapped_role: Role | null; member_count: number }>();

  const bySlug = new Map<string, { name: string; display_name: string; source: "scim" | "devices" | "both"; scim_id: string | null; mapped_role: Role | null; scim_members: number; devices: string[] }>();
  for (const g of synced) {
    bySlug.set(g.slug, { name: g.slug, display_name: g.display_name, source: "scim", scim_id: g.id, mapped_role: g.mapped_role, scim_members: Number(g.member_count ?? 0), devices: [] });
  }
  for (const d of devs) {
    for (const grp of parseJsonCol<string[]>(d.groups, [])) {
      const hit = bySlug.get(grp);
      if (hit) {
        hit.devices.push(d.hostname);
        if (hit.source === "scim") hit.source = "both";
      } else {
        bySlug.set(grp, { name: grp, display_name: grp, source: "devices", scim_id: null, mapped_role: null, scim_members: 0, devices: [d.hostname] });
      }
    }
  }
  return { groups: [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name)) };
}

// ---- SCIM 2.0 protocol authentication & role reconciliation ----

interface ScimAuth { tenantId: string; issuer: string; tokenId: string }

async function authScim(ctx: Ctx, req: Request): Promise<ScimAuth> {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(scim_[0-9a-f]{48})$/i.exec(h.trim());
  if (!m) throw new HttpError(401, "invalid_scim_token", "missing or invalid SCIM bearer token");
  const hash = await sha256hex(m[1].toLowerCase());
  const row = await ctx.env.DB.prepare(
    "SELECT id, tenant_id, issuer, expires_at FROM scim_tokens WHERE token_hash=?",
  ).bind(hash).first<{ id: string; tenant_id: string; issuer: string; expires_at: number }>();
  if (!row || Number(row.expires_at) <= ctx.now)
    throw new HttpError(401, "invalid_scim_token", "SCIM token is invalid or expired");
  await ctx.env.DB.prepare("UPDATE scim_tokens SET last_used_at=? WHERE id=?").bind(ctx.now, row.id).run();
  return { tenantId: row.tenant_id, issuer: row.issuer, tokenId: row.id };
}

/** Reconcile one SCIM user's console administrator seat & browser sessions from their active SCIM groups. */
async function reconcileScimUser(ctx: Ctx, auth: ScimAuth, userId: string): Promise<void> {
  const u = await ctx.env.DB.prepare(
    "SELECT id, email, active FROM scim_users WHERE id=? AND tenant_id=?",
  ).bind(userId, auth.tenantId).first<{ id: string; email: string; active: number }>();

  const existing = await ctx.env.DB.prepare(
    "SELECT id, sub, email, role, scim_user_id FROM admins WHERE tenant_id=? AND (scim_user_id=? OR (issuer=? AND email=?))",
  ).bind(auth.tenantId, userId, auth.issuer, u?.email ?? "__none__").first<{ id: string; sub: string | null; email: string; role: Role; scim_user_id: string | null }>();

  let targetRole: Role | null = null;
  if (u && u.active) {
    const { results: roles } = await ctx.env.DB.prepare(
      "SELECT g.mapped_role FROM scim_group_members m JOIN scim_groups g ON g.id=m.group_id AND g.tenant_id=m.tenant_id WHERE m.tenant_id=? AND m.user_id=? AND g.mapped_role IS NOT NULL",
    ).bind(auth.tenantId, userId).all<{ mapped_role: Role }>();
    const set = new Set(roles.map((r) => r.mapped_role));
    targetRole = ROLE_ORDER.find((r) => set.has(r)) ?? null;
  }

  if (!targetRole) {
    // Active SCIM user not yet placed in a SCIM role group: keep any pre-existing manual / bootstrap admin seat intact
    if (!existing || (u && u.active && !existing.scim_user_id)) return;
    if (existing.role === "owner") {
      const others = await ctx.env.DB.prepare(
        "SELECT COUNT(*) AS n FROM admins WHERE tenant_id=? AND role='owner' AND id<>?",
      ).bind(auth.tenantId, existing.id).first<{ n: number }>();
      if ((others?.n ?? 0) < 1)
        throw new HttpError(409, "last_owner", "cannot deprovision the organisation's last owner");
    }
    await ctx.env.DB.prepare("DELETE FROM admins WHERE id=? AND tenant_id=?").bind(existing.id, auth.tenantId).run();
    // Terminate any active browser sessions for this deprovisioned identity
    if (existing.sub) {
      await ctx.env.DB.prepare("DELETE FROM sessions WHERE issuer=? AND sub=?").bind(auth.issuer, existing.sub).run();
    }
    if (existing.email) {
      await ctx.env.DB.prepare("DELETE FROM sessions WHERE issuer=? AND email=?").bind(auth.issuer, existing.email).run();
    }
    await audit(ctx, auth.tenantId, "system:scim", "scim.admin.deprovision", existing.email || userId);
    return;
  }

  if (existing) {
    if (existing.role === "owner" && targetRole !== "owner") {
      const others = await ctx.env.DB.prepare(
        "SELECT COUNT(*) AS n FROM admins WHERE tenant_id=? AND role='owner' AND id<>?",
      ).bind(auth.tenantId, existing.id).first<{ n: number }>();
      if ((others?.n ?? 0) < 1)
        throw new HttpError(409, "last_owner", "cannot demote the organisation's last owner via SCIM");
    }
    await ctx.env.DB.prepare("UPDATE admins SET role=?, email=?, scim_user_id=? WHERE id=? AND tenant_id=?")
      .bind(targetRole, u!.email, userId, existing.id, auth.tenantId).run();
  } else {
    await ctx.env.DB.prepare(
      "INSERT INTO admins (id, tenant_id, issuer, sub, email, role, created_at, scim_user_id) VALUES (?,?,?,NULL,?,?,?,?)",
    ).bind(randomId(), auth.tenantId, auth.issuer, u!.email, targetRole, ctx.now, userId).run();
    await audit(ctx, auth.tenantId, "system:scim", "scim.admin.provision", `${u!.email} (${targetRole})`);
  }
}

interface ScimUserRow {
  id: string; external_id: string | null; user_name: string; email: string; display_name: string; active: number; created_at: number; updated_at: number;
}
interface ScimGroupRow {
  id: string; external_id: string | null; display_name: string; slug: string; mapped_role: Role | null; created_at: number; updated_at: number;
}

function userResource(base: string, u: ScimUserRow, groups: { id: string; display_name: string }[] = []) {
  return {
    schemas: [USER_SCHEMA],
    id: u.id,
    ...(u.external_id ? { externalId: u.external_id } : {}),
    userName: u.user_name,
    displayName: u.display_name || u.user_name,
    active: !!u.active,
    emails: [{ value: u.email, primary: true }],
    groups: groups.map((g) => ({ value: g.id, display: g.display_name })),
    meta: { resourceType: "User", created: iso(Number(u.created_at)), lastModified: iso(Number(u.updated_at)), location: `${base}/scim/v2/Users/${u.id}` },
  };
}

function groupResource(base: string, g: ScimGroupRow, members: { id: string; user_name: string }[]) {
  return {
    schemas: [GROUP_SCHEMA],
    id: g.id,
    ...(g.external_id ? { externalId: g.external_id } : {}),
    displayName: g.display_name,
    members: members.map((m) => ({ value: m.id, display: m.user_name })),
    meta: { resourceType: "Group", created: iso(Number(g.created_at)), lastModified: iso(Number(g.updated_at)), location: `${base}/scim/v2/Groups/${g.id}` },
  };
}

function parseEmailFromScim(b: Record<string, unknown>, fallbackUserName: string): string {
  const emails = Array.isArray(b.emails) ? b.emails : [];
  const primary = emails.find((e) => e && typeof e === "object" && (e as any).primary && typeof (e as any).value === "string") ?? emails[0];
  const raw = (primary && typeof (primary as any).value === "string" ? (primary as any).value : fallbackUserName).trim().toLowerCase();
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(raw)) throw new HttpError(400, "bad_field", "valid email / userName is required");
  return raw;
}

function parseEqFilter(filter: string | null): { attr: string; val: string } | null {
  if (!filter) return null;
  const m = /^\s*([A-Za-z0-9_.]+)\s+eq\s+"([^"]*)"\s*$/i.exec(filter);
  return m ? { attr: m[1].toLowerCase(), val: m[2] } : null;
}

async function getUserWithGroups(ctx: Ctx, base: string, tenantId: string, id: string) {
  const u = await ctx.env.DB.prepare("SELECT * FROM scim_users WHERE id=? AND tenant_id=?").bind(id, tenantId).first<ScimUserRow>();
  if (!u) return null;
  const { results: gs } = await ctx.env.DB.prepare(
    "SELECT g.id, g.display_name FROM scim_group_members m JOIN scim_groups g ON g.id=m.group_id AND g.tenant_id=m.tenant_id WHERE m.tenant_id=? AND m.user_id=?",
  ).bind(tenantId, id).all<{ id: string; display_name: string }>();
  return userResource(base, u, gs);
}

async function getGroupWithMembers(ctx: Ctx, base: string, tenantId: string, id: string) {
  const g = await ctx.env.DB.prepare("SELECT * FROM scim_groups WHERE id=? AND tenant_id=?").bind(id, tenantId).first<ScimGroupRow>();
  if (!g) return null;
  const { results: ms } = await ctx.env.DB.prepare(
    "SELECT u.id, u.user_name FROM scim_group_members m JOIN scim_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id WHERE m.tenant_id=? AND m.group_id=?",
  ).bind(tenantId, id).all<{ id: string; user_name: string }>();
  return groupResource(base, g, ms);
}

export async function handleScim(ctx: Ctx, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const base = url.origin;
  const p = url.pathname.replace(/\/+$/, "");

  try {
    const auth = await authScim(ctx, req);

    if (p === "/scim/v2/ServiceProviderConfig" && req.method === "GET") {
      return scimRes({
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
        patch: { supported: true },
        bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
        filter: { supported: true, maxResults: 200 },
        changePassword: { supported: false },
        sort: { supported: false },
        etag: { supported: false },
        authenticationSchemes: [{ type: "oauthbearertoken", name: "OAuth Bearer Token", description: "Per-tenant Obuntu Cloud SCIM bearer token", primary: true }],
      });
    }

    if (p === "/scim/v2/ResourceTypes" && req.method === "GET") {
      return scimRes({
        schemas: [LIST_SCHEMA], totalResults: 2, Resources: [
          { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "User", name: "User", endpoint: "/Users", schema: USER_SCHEMA },
          { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "Group", name: "Group", endpoint: "/Groups", schema: GROUP_SCHEMA },
        ],
      });
    }

    if (p === "/scim/v2/Schemas" && req.method === "GET") {
      return scimRes({ schemas: [LIST_SCHEMA], totalResults: 2, Resources: [{ id: USER_SCHEMA, name: "User" }, { id: GROUP_SCHEMA, name: "Group" }] });
    }

    // ---- /scim/v2/Users ----
    if (p === "/scim/v2/Users" && req.method === "GET") {
      const f = parseEqFilter(url.searchParams.get("filter"));
      let rows: ScimUserRow[];
      if (f && (f.attr === "username" || f.attr === "emails.value")) {
        rows = (await ctx.env.DB.prepare("SELECT * FROM scim_users WHERE tenant_id=? AND (LOWER(user_name)=LOWER(?) OR email=LOWER(?))")
          .bind(auth.tenantId, f.val, f.val).all<ScimUserRow>()).results;
      } else if (f && f.attr === "externalid") {
        rows = (await ctx.env.DB.prepare("SELECT * FROM scim_users WHERE tenant_id=? AND external_id=?")
          .bind(auth.tenantId, f.val).all<ScimUserRow>()).results;
      } else {
        rows = (await ctx.env.DB.prepare("SELECT * FROM scim_users WHERE tenant_id=? ORDER BY user_name LIMIT 200")
          .bind(auth.tenantId).all<ScimUserRow>()).results;
      }
      const resources = [];
      for (const r of rows) resources.push((await getUserWithGroups(ctx, base, auth.tenantId, r.id))!);
      return scimRes({ schemas: [LIST_SCHEMA], totalResults: resources.length, startIndex: 1, itemsPerPage: resources.length, Resources: resources });
    }

    if (p === "/scim/v2/Users" && req.method === "POST") {
      const b = await readJson(req, 32 * 1024);
      const userName = typeof b.userName === "string" ? b.userName.trim().toLowerCase() : "";
      if (!userName || userName.length > 254) return scimErr(400, "userName is required", "invalidValue");
      const email = parseEmailFromScim(b, userName);
      const displayName = typeof b.displayName === "string" ? b.displayName.trim().slice(0, 120) : "";
      const extId = typeof b.externalId === "string" ? b.externalId.slice(0, 120) : null;
      const active = b.active === false ? 0 : 1;
      const dup = await ctx.env.DB.prepare("SELECT id FROM scim_users WHERE tenant_id=? AND user_name=?").bind(auth.tenantId, userName).first();
      if (dup) return scimErr(409, "userName already exists", "uniqueness");
      const id = randomId();
      await ctx.env.DB.prepare(
        "INSERT INTO scim_users (id, tenant_id, external_id, user_name, email, display_name, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      ).bind(id, auth.tenantId, extId, userName, email, displayName, active, ctx.now, ctx.now).run();
      await reconcileScimUser(ctx, auth, id);
      return scimRes(await getUserWithGroups(ctx, base, auth.tenantId, id), 201);
    }

    let m = /^\/scim\/v2\/Users\/([0-9a-f]{32})$/.exec(p);
    if (m) {
      const uid = m[1];
      const cur = await ctx.env.DB.prepare("SELECT * FROM scim_users WHERE id=? AND tenant_id=?").bind(uid, auth.tenantId).first<ScimUserRow>();
      if (!cur) return scimErr(404, "User not found");

      if (req.method === "GET") return scimRes(await getUserWithGroups(ctx, base, auth.tenantId, uid));

      if (req.method === "PUT") {
        const b = await readJson(req, 32 * 1024);
        const userName = typeof b.userName === "string" ? b.userName.trim().toLowerCase() : cur.user_name;
        const email = b.emails !== undefined || b.userName !== undefined ? parseEmailFromScim(b, userName) : cur.email;
        const displayName = typeof b.displayName === "string" ? b.displayName.trim().slice(0, 120) : cur.display_name;
        const extId = typeof b.externalId === "string" ? b.externalId.slice(0, 120) : cur.external_id;
        const active = b.active === undefined ? cur.active : b.active ? 1 : 0;
        await ctx.env.DB.prepare("UPDATE scim_users SET external_id=?, user_name=?, email=?, display_name=?, active=?, updated_at=? WHERE id=? AND tenant_id=?")
          .bind(extId, userName, email, displayName, active, ctx.now, uid, auth.tenantId).run();
        await reconcileScimUser(ctx, auth, uid);
        return scimRes(await getUserWithGroups(ctx, base, auth.tenantId, uid));
      }

      if (req.method === "PATCH") {
        const b = await readJson(req, 32 * 1024);
        const ops = Array.isArray(b.Operations) ? b.Operations : [];
        let active = cur.active, displayName = cur.display_name, email = cur.email;
        for (const op of ops) {
          if (!op || typeof op !== "object") continue;
          const kind = String((op as any).op ?? "").toLowerCase();
          const path = String((op as any).path ?? "").toLowerCase();
          const val = (op as any).value;
          if (kind === "replace" || kind === "add") {
            if (path === "active") active = val ? 1 : 0;
            else if (path === "displayname" && typeof val === "string") displayName = val.slice(0, 120);
            else if (!path && val && typeof val === "object") {
              if ("active" in val) active = (val as any).active ? 1 : 0;
              if (typeof (val as any).displayName === "string") displayName = (val as any).displayName.slice(0, 120);
              if (Array.isArray((val as any).emails)) email = parseEmailFromScim(val as Record<string, unknown>, cur.user_name);
            }
          }
        }
        await ctx.env.DB.prepare("UPDATE scim_users SET active=?, display_name=?, email=?, updated_at=? WHERE id=? AND tenant_id=?")
          .bind(active, displayName, email, ctx.now, uid, auth.tenantId).run();
        await reconcileScimUser(ctx, auth, uid);
        return scimRes(await getUserWithGroups(ctx, base, auth.tenantId, uid));
      }

      if (req.method === "DELETE") {
        await ctx.env.DB.prepare("UPDATE scim_users SET active=0 WHERE id=? AND tenant_id=?").bind(uid, auth.tenantId).run();
        await reconcileScimUser(ctx, auth, uid);
        await ctx.env.DB.prepare("DELETE FROM scim_group_members WHERE tenant_id=? AND user_id=?").bind(auth.tenantId, uid).run();
        await ctx.env.DB.prepare("DELETE FROM scim_users WHERE id=? AND tenant_id=?").bind(uid, auth.tenantId).run();
        return new Response(null, { status: 204 });
      }
    }

    // ---- /scim/v2/Groups ----
    if (p === "/scim/v2/Groups" && req.method === "GET") {
      const f = parseEqFilter(url.searchParams.get("filter"));
      const rows = f && f.attr === "displayname"
        ? (await ctx.env.DB.prepare("SELECT * FROM scim_groups WHERE tenant_id=? AND LOWER(display_name)=LOWER(?)").bind(auth.tenantId, f.val).all<ScimGroupRow>()).results
        : (await ctx.env.DB.prepare("SELECT * FROM scim_groups WHERE tenant_id=? ORDER BY display_name LIMIT 200").bind(auth.tenantId).all<ScimGroupRow>()).results;
      const resources = [];
      for (const g of rows) resources.push((await getGroupWithMembers(ctx, base, auth.tenantId, g.id))!);
      return scimRes({ schemas: [LIST_SCHEMA], totalResults: resources.length, startIndex: 1, itemsPerPage: resources.length, Resources: resources });
    }

    if (p === "/scim/v2/Groups" && req.method === "POST") {
      const b = await readJson(req, 64 * 1024);
      const displayName = typeof b.displayName === "string" ? b.displayName.trim() : "";
      if (!displayName || displayName.length > 80 || /[\u0000-\u001f<>]/.test(displayName))
        return scimErr(400, "displayName is not valid", "invalidValue");
      const dup = await ctx.env.DB.prepare("SELECT id FROM scim_groups WHERE tenant_id=? AND LOWER(display_name)=LOWER(?)")
        .bind(auth.tenantId, displayName).first();
      if (dup) return scimErr(409, "displayName already exists", "uniqueness");
      const id = randomId();
      const slug = slugifyGroup(displayName);
      const mappedRole = inferMappedRole(displayName, b.role);
      const extId = typeof b.externalId === "string" ? b.externalId.slice(0, 120) : null;
      await ctx.env.DB.prepare(
        "INSERT INTO scim_groups (id, tenant_id, external_id, display_name, slug, mapped_role, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
      ).bind(id, auth.tenantId, extId, displayName, slug, mappedRole, ctx.now, ctx.now).run();

      const members = Array.isArray(b.members) ? b.members : [];
      const touched = new Set<string>();
      for (const mem of members) {
        const uid = typeof mem?.value === "string" ? mem.value : "";
        const exists = uid ? await ctx.env.DB.prepare("SELECT id FROM scim_users WHERE id=? AND tenant_id=?").bind(uid, auth.tenantId).first() : null;
        if (exists) {
          await ctx.env.DB.prepare("INSERT OR IGNORE INTO scim_group_members (tenant_id, group_id, user_id) VALUES (?,?,?)")
            .bind(auth.tenantId, id, uid).run();
          touched.add(uid);
        }
      }
      for (const uid of touched) await reconcileScimUser(ctx, auth, uid);
      await audit(ctx, auth.tenantId, "system:scim", "scim.group.create", `${displayName} (${slug}${mappedRole ? " -> " + mappedRole : ""})`);
      return scimRes(await getGroupWithMembers(ctx, base, auth.tenantId, id), 201);
    }

    m = /^\/scim\/v2\/Groups\/([0-9a-f]{32})$/.exec(p);
    if (m) {
      const gid = m[1];
      const cur = await ctx.env.DB.prepare("SELECT * FROM scim_groups WHERE id=? AND tenant_id=?").bind(gid, auth.tenantId).first<ScimGroupRow>();
      if (!cur) return scimErr(404, "Group not found");

      if (req.method === "GET") return scimRes(await getGroupWithMembers(ctx, base, auth.tenantId, gid));

      if (req.method === "PUT") {
        const b = await readJson(req, 64 * 1024);
        const displayName = typeof b.displayName === "string" && b.displayName.trim() ? b.displayName.trim().slice(0, 80) : cur.display_name;
        const slug = slugifyGroup(displayName);
        const mappedRole = inferMappedRole(displayName, b.role);
        await ctx.env.DB.prepare("UPDATE scim_groups SET display_name=?, slug=?, mapped_role=?, updated_at=? WHERE id=? AND tenant_id=?")
          .bind(displayName, slug, mappedRole, ctx.now, gid, auth.tenantId).run();
        const prev = (await ctx.env.DB.prepare("SELECT user_id FROM scim_group_members WHERE tenant_id=? AND group_id=?")
          .bind(auth.tenantId, gid).all<{ user_id: string }>()).results.map((x) => x.user_id);
        await ctx.env.DB.prepare("DELETE FROM scim_group_members WHERE tenant_id=? AND group_id=?").bind(auth.tenantId, gid).run();
        const touched = new Set<string>(prev);
        for (const mem of Array.isArray(b.members) ? b.members : []) {
          const uid = typeof mem?.value === "string" ? mem.value : "";
          const exists = uid ? await ctx.env.DB.prepare("SELECT id FROM scim_users WHERE id=? AND tenant_id=?").bind(uid, auth.tenantId).first() : null;
          if (exists) {
            await ctx.env.DB.prepare("INSERT OR IGNORE INTO scim_group_members (tenant_id, group_id, user_id) VALUES (?,?,?)")
              .bind(auth.tenantId, gid, uid).run();
            touched.add(uid);
          }
        }
        for (const uid of touched) await reconcileScimUser(ctx, auth, uid);
        return scimRes(await getGroupWithMembers(ctx, base, auth.tenantId, gid));
      }

      if (req.method === "PATCH") {
        const b = await readJson(req, 64 * 1024);
        const ops = Array.isArray(b.Operations) ? b.Operations : [];
        const touched = new Set<string>();
        for (const op of ops) {
          if (!op || typeof op !== "object") continue;
          const kind = String((op as any).op ?? "").toLowerCase();
          const rawPath = String((op as any).path ?? "");
          const val = (op as any).value;

          if ((kind === "replace" || kind === "add") && rawPath.toLowerCase() === "displayname" && typeof val === "string") {
            const dn = val.trim().slice(0, 80);
            await ctx.env.DB.prepare("UPDATE scim_groups SET display_name=?, slug=?, mapped_role=?, updated_at=? WHERE id=? AND tenant_id=?")
              .bind(dn, slugifyGroup(dn), inferMappedRole(dn), ctx.now, gid, auth.tenantId).run();
          } else if (kind === "add" && rawPath.toLowerCase() === "members" && Array.isArray(val)) {
            for (const mem of val) {
              const uid = typeof mem?.value === "string" ? mem.value : "";
              const exists = uid ? await ctx.env.DB.prepare("SELECT id FROM scim_users WHERE id=? AND tenant_id=?").bind(uid, auth.tenantId).first() : null;
              if (exists) {
                await ctx.env.DB.prepare("INSERT OR IGNORE INTO scim_group_members (tenant_id, group_id, user_id) VALUES (?,?,?)")
                  .bind(auth.tenantId, gid, uid).run();
                touched.add(uid);
              }
            }
          } else if (kind === "replace" && rawPath.toLowerCase() === "members" && Array.isArray(val)) {
            const prev = (await ctx.env.DB.prepare("SELECT user_id FROM scim_group_members WHERE tenant_id=? AND group_id=?")
              .bind(auth.tenantId, gid).all<{ user_id: string }>()).results;
            for (const x of prev) touched.add(x.user_id);
            await ctx.env.DB.prepare("DELETE FROM scim_group_members WHERE tenant_id=? AND group_id=?").bind(auth.tenantId, gid).run();
            for (const mem of val) {
              const uid = typeof mem?.value === "string" ? mem.value : "";
              const exists = uid ? await ctx.env.DB.prepare("SELECT id FROM scim_users WHERE id=? AND tenant_id=?").bind(uid, auth.tenantId).first() : null;
              if (exists) {
                await ctx.env.DB.prepare("INSERT OR IGNORE INTO scim_group_members (tenant_id, group_id, user_id) VALUES (?,?,?)")
                  .bind(auth.tenantId, gid, uid).run();
                touched.add(uid);
              }
            }
          } else if (kind === "remove") {
            const matchVal = /^members\[value\s+eq\s+"([0-9a-f]{32})"\]$/i.exec(rawPath);
            if (matchVal) {
              await ctx.env.DB.prepare("DELETE FROM scim_group_members WHERE tenant_id=? AND group_id=? AND user_id=?")
                .bind(auth.tenantId, gid, matchVal[1]).run();
              touched.add(matchVal[1]);
            } else if (rawPath.toLowerCase() === "members" && Array.isArray(val)) {
              for (const mem of val) {
                const uid = typeof mem?.value === "string" ? mem.value : "";
                if (uid) {
                  await ctx.env.DB.prepare("DELETE FROM scim_group_members WHERE tenant_id=? AND group_id=? AND user_id=?")
                    .bind(auth.tenantId, gid, uid).run();
                  touched.add(uid);
                }
              }
            }
          }
        }
        await ctx.env.DB.prepare("UPDATE scim_groups SET updated_at=? WHERE id=? AND tenant_id=?").bind(ctx.now, gid, auth.tenantId).run();
        for (const uid of touched) await reconcileScimUser(ctx, auth, uid);
        return scimRes(await getGroupWithMembers(ctx, base, auth.tenantId, gid));
      }

      if (req.method === "DELETE") {
        const prev = (await ctx.env.DB.prepare("SELECT user_id FROM scim_group_members WHERE tenant_id=? AND group_id=?")
          .bind(auth.tenantId, gid).all<{ user_id: string }>()).results.map((x) => x.user_id);
        await ctx.env.DB.prepare("DELETE FROM scim_group_members WHERE tenant_id=? AND group_id=?").bind(auth.tenantId, gid).run();
        await ctx.env.DB.prepare("DELETE FROM scim_groups WHERE id=? AND tenant_id=?").bind(gid, auth.tenantId).run();
        for (const uid of prev) await reconcileScimUser(ctx, auth, uid);
        await audit(ctx, auth.tenantId, "system:scim", "scim.group.delete", cur.display_name);
        return new Response(null, { status: 204 });
      }
    }

    return scimErr(404, "SCIM endpoint not found");
  } catch (e) {
    if (e instanceof HttpError) {
      const scimType = e.status === 409 ? "uniqueness" : e.status === 400 ? "invalidValue" : undefined;
      return scimErr(e.status, e.message, scimType);
    }
    return scimErr(500, "internal error");
  }
}
