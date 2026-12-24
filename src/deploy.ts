// Deploy: apps from Git or an image, databases and ready-made services on the organisation's own servers.
//   * A server runs obuntu-deployd (console/public/agent/). It connects OUT to this API with its own token and asks
//     for work, so Cloud never holds an SSH key and the server needs no open management port.
//   * Every job is a structured description, never a shell command written here. The agent builds argument lists from it.
//   * Variables, job descriptions and webhook secrets are wrapped with MASTER_KEY; the token and the install code are
//     stored only as hashes. Secret values leave only through GET .../secrets, which is written to the audit log.
import { b64, fromUtf8, randomBytes, randomId, sha256hex, timingSafeEqual, unwrapKey, utf8, hex, wrapKey } from "./crypto.ts";
import { adminAuth } from "./admin.ts";
import { checkRateLimit } from "./guard.ts";
import { can, require_, type Cap } from "./roles.ts";
import { tenantDbById } from "./tenancy.ts";
import { ENGINES, TEMPLATES, type CatalogContainer } from "./deploy-catalog.ts";
import { HttpError, type Ctx, type D1Like } from "./types.ts";
import { audit, iso, json, NAME_RE, parseJsonCol, readJson, str } from "./util.ts";

const MIN = 60_000, HOUR = 3_600_000, DAY = 24 * HOUR;
export const ONLINE_MS = 45_000;
const CODE_MS = HOUR, STUCK_MS = 20 * MIN, KEEP_JOBS = 40;
const LOG_CHUNK = 64 * 1024, LOG_CHUNKS = 4000;

type Kind = "app" | "database" | "service";
interface Var { v: string; secret?: boolean; build?: boolean }
interface Private { vars: Record<string, Var>; git_token?: string }
export interface Config {
  source?: { type: "git"; url: string; branch: string; dir: string } | { type: "image"; image: string };
  build?: { type: "auto" | "dockerfile" | "static"; dockerfile?: string; publish_dir?: string; build_command?: string; start_command?: string };
  template?: string; version?: string;
  compose?: string; main?: string;            // a Compose file (template "compose") and which of its parts is the website
  port?: number; domains: string[]; health_path?: string; memory_mb?: number;
  volumes?: { name: string; path: string }[];
  autodeploy?: boolean; backup?: { every_hours: number; keep: number };
}
interface Server { id: string; tenant_id: string; name: string; created_at: number; join_expires: number | null; token_hash: string | null; last_seen: number | null; hot_until: number; facts: string; domain: string; https: number }
interface Replica { resource_id: string; server_id: string; tenant_id: string; state: string; state_note: string; stats: string; deployed_at: number | null; created_at: number }
interface Resource { id: string; tenant_id: string; project_id: string; env_id: string; server_id: string; kind: Kind; name: string; slug: string; config: string; vars_enc: string; hook_enc: string; state: string; state_note: string; stats: string; created_at: number; updated_at: number; deployed_at: number | null }
interface Job { id: string; tenant_id: string; server_id: string; resource_id: string; kind: string; state: string; actor: string; cause: string; spec_enc: string; result: string; error: string; created_at: number; started_at: number | null; finished_at: number | null; touched_at: number | null }

const bad = (m: string) => new HttpError(400, "bad_field", m);
const HEXID = /^[0-9a-f]{32}$/;
const SLUG_RE = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$|^[a-z]$/;
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const IMAGE_RE = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?(:\d{1,5})?(\/[a-z0-9]([a-z0-9._-]*[a-z0-9])?)*(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(@sha256:[0-9a-f]{64})?$/;
const GIT_RE = /^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/[A-Za-z0-9._~/+-]+$/;
const BRANCH_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,120}$/;
const REL_RE = /^(?![-/])(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._/ -]{1,200}$/;
const ABS_RE = /^\/(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._/-]{1,200}$/;
const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_RE = /^[a-z0-9-]{1,40}$/;
const PREFIX_RE = /^(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._/-]{0,120}$/;
const CONTAINER_RE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const CWD_RE = /^\/[^\u0000-\u001f]{0,400}$/;

interface BackupStorageRow { tenant_id: string; endpoint: string; bucket: string; region: string; prefix: string; creds_enc: string; enabled: number; updated_at: number }
interface BackupStorageCreds { access_key: string; secret_key: string }
interface RemoteBackupTarget { endpoint: string; bucket: string; region: string; prefix: string; access_key: string; secret_key: string }

function parseEndpoint(v: unknown): string {
  let u: URL;
  try { u = new URL(String(v ?? "").trim()); } catch { throw bad("Give a valid storage address, such as https://account.r2.cloudflarestorage.com"); }
  if (u.username || u.password || u.search || u.hash) throw bad("The storage address must not include a password or query");
  const host = u.hostname.toLowerCase();
  if (!host || host === "169.254.169.254" || host === "metadata.google.internal" || host === "[fd00:ec2::254]") throw bad("That storage address is not allowed");
  const lan = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && lan)) throw bad("The storage address must use https:// (plain http:// is only allowed on a local network)");
  return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
}

async function remoteFor(ctx: Ctx, db: D1Like, tid: string, requireEnabled: boolean): Promise<RemoteBackupTarget | null> {
  const row = await db.prepare("SELECT * FROM deploy_backup_storage WHERE tenant_id=?").bind(tid).first<BackupStorageRow>();
  if (!row || (requireEnabled && !row.enabled)) return null;
  const creds = await unseal<BackupStorageCreds>(ctx, row.creds_enc, `backup-storage:${tid}`);
  return { endpoint: row.endpoint, bucket: row.bucket, region: row.region, prefix: row.prefix, access_key: creds.access_key, secret_key: creds.secret_key };
}

export const slugify = (s: string) => {
  const x = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 36).replace(/-+$/, "");
  return x || "app";
};
/** nginx -> docker.io/library/nginx:latest, the way people already write image names. */
export function fullImage(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s.length > 300 || !IMAGE_RE.test(s)) throw bad("That image name is not valid. Example: ghcr.io/you/app:1.2");
  const first = s.split("/")[0];
  const withHost = s.includes("/") && (/[.:]/.test(first) || first === "localhost") ? s : s.includes("/") ? `docker.io/${s}` : `docker.io/library/${s}`;
  const last = withHost.split("/").pop()!;
  return /[:@]/.test(last) ? withHost : `${withHost}:latest`;
}
const secret = (n = 24) => b64(randomBytes(n)).replace(/[+/=]/g, "").padEnd(n, "x").slice(0, n);
const newToken = (tid: string, p: string) => `${p}_${tid}_${hex(randomBytes(24))}`;
const seal = async (ctx: Ctx, v: unknown, aad: string) => wrapKey(ctx.env.MASTER_KEY, utf8(JSON.stringify(v)), `deploy:${aad}`);
const unseal = async <T>(ctx: Ctx, s: string, aad: string) => JSON.parse(fromUtf8(await unwrapKey(ctx.env.MASTER_KEY, s, `deploy:${aad}`))) as T;

// ---- who is asking ----
interface Admin { db: D1Like; tid: string; who: string; manage: boolean }
async function admin(ctx: Ctx, req: Request, cap: Cap): Promise<Admin> {
  const { actor, memberships } = await adminAuth(ctx, req);
  if (!memberships.length) throw new HttpError(403, "not_an_admin");
  const want = req.headers.get("x-obuntu-tenant");
  const m = want ? memberships.find((x) => x.tenant_id === want) : memberships.length === 1 ? memberships[0] : undefined;
  if (!m) throw new HttpError(want ? 403 : 400, want ? "not_an_admin" : "tenant_required", "send X-Obuntu-Tenant: <tenant id>");
  require_(m.role, cap);
  return { db: (await tenantDbById(ctx, m.tenant_id)).db, tid: m.tenant_id, who: actor.email || actor.sub, manage: can(m.role, "deploy.manage") };
}
async function one<T>(a: { db: D1Like; tid: string }, table: string, id: unknown, what: string): Promise<T> {
  const r = typeof id === "string" && HEXID.test(id) ? await a.db.prepare(`SELECT * FROM ${table} WHERE id=? AND tenant_id=?`).bind(id, a.tid).first<T>() : null;
  if (!r) throw new HttpError(404, "not_found", `There is no such ${what}.`);
  return r;
}
const heat = (a: Admin, ctx: Ctx) => a.db.prepare("UPDATE deploy_servers SET hot_until=? WHERE tenant_id=? AND hot_until<?").bind(ctx.now + 2 * MIN, a.tid, ctx.now + MIN).run();

// ---- web addresses ----
const plainOnly = (d: string) => d === "localhost" || d.endsWith(".localhost") || d.endsWith(".sslip.io");
const usesHttps = (s: Server, d: string) => !!s.https && !plainOnly(d);
function urlOf(s: Server, d: string): string {
  const f = parseJsonCol<{ http_port?: number; https_port?: number }>(s.facts, {});
  const tls = usesHttps(s, d), port = tls ? f.https_port ?? 443 : f.http_port ?? 80;
  return `${tls ? "https" : "http"}://${d}${port === (tls ? 443 : 80) ? "" : `:${port}`}`;
}

// ---- settings of a resource ----
const int = (v: unknown, name: string, lo: number, hi: number) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw bad(`${name} must be a whole number from ${lo} to ${hi}`); return n; };
function rel(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null || v === "" || v === "." || v === "/") return undefined;
  const s = String(v).replace(/^\.?\/+/, "").replace(/\/+$/, "");
  if (!REL_RE.test(s)) throw bad(`${name} must be a folder or file inside the repository`);
  return s;
}
function cmd(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || v.length > 500 || /[\u0000-\u001f]/.test(v)) throw bad(`${name} must be one line`);
  return v.trim();
}
export function parseConfig(kind: Kind, b: Record<string, any>, cur?: Config): Config {
  const c: Config = { ...(cur ?? { domains: [] }) };
  if (b.domains !== undefined) {
    if (!Array.isArray(b.domains) || b.domains.length > 20) throw bad("Give at most 20 web addresses");
    c.domains = [...new Set(b.domains.map((d: unknown) => {
      const s = String(d).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/:].*$/, "");
      if (!DOMAIN_RE.test(s)) throw bad(`"${String(d).slice(0, 60)}" is not a web address. Example: app.example.com`);
      return s;
    }))];
  }
  if (b.memory_mb !== undefined) c.memory_mb = b.memory_mb === null || b.memory_mb === "" ? undefined : int(b.memory_mb, "Memory", 64, 1048576);
  if (b.backup !== undefined) c.backup = b.backup ? { every_hours: int(b.backup.every_hours ?? 24, "Backup interval", 1, 720), keep: int(b.backup.keep ?? 7, "Backups to keep", 1, 90) } : undefined;
  if (kind === "database") {
    if (!cur) {
      const e = ENGINES.find((x) => x.id === b.template);
      if (!e) throw bad("Choose a database");
      c.template = e.id; c.version = e.versions.some((v) => v.id === b.version) ? b.version : e.versions[0].id;
    }
    c.domains = [];
    return c;
  }
  if (kind === "service") {
    if (!cur) { if (b.template !== "compose" && !TEMPLATES.some((x) => x.id === b.template)) throw bad("Choose an app"); c.template = b.template; }
    if (c.template === "compose") {
      if (b.compose !== undefined || !cur) {
        if (typeof b.compose !== "string" || !/^\s*services\s*:/m.test(b.compose)) throw bad('Paste a Compose file: it has a line that says "services:"');
        if (b.compose.length > 100_000 || b.compose.includes("\u0000")) throw bad("That Compose file is too big");
        c.compose = b.compose;
      }
      if (b.main !== undefined) { if (b.main && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(b.main)) throw bad("That is not the name of a part in the file"); c.main = b.main || undefined; }
      if (b.port !== undefined) c.port = b.port ? int(b.port, "Port", 1, 65535) : undefined;
    }
    return c;
  }
  if (b.source !== undefined || !cur) {
    const s = b.source ?? {};
    if (s.type === "git") {
      const url = String(s.url ?? "").trim().replace(/\/+$/, "").replace(/^(?![a-z+]+:\/\/|[^/]*@)/i, "https://");
      if (url.length > 300 || !GIT_RE.test(url)) throw bad("Give the https:// address of the repository, without a password in it");
      const branch = String(s.branch || "main").trim();
      if (!BRANCH_RE.test(branch)) throw bad("That branch name is not valid");
      c.source = { type: "git", url, branch, dir: rel(s.dir, "Folder") ?? "" };
    } else if (s.type === "image") c.source = { type: "image", image: fullImage(s.image) };
    else throw bad("Choose where the app comes from: a Git repository or an image");
  }
  if (b.build !== undefined || (!c.build && c.source?.type === "git")) {
    const x = b.build ?? {}, type = x.type ?? "auto";
    if (!["auto", "dockerfile", "static"].includes(type)) throw bad("Build must be auto, dockerfile or static");
    c.build = { type, dockerfile: rel(x.dockerfile, "Dockerfile"), publish_dir: rel(x.publish_dir, "Published folder"), build_command: cmd(x.build_command, "Build command"), start_command: cmd(x.start_command, "Start command") };
  }
  if (b.port !== undefined || !c.port) c.port = int(b.port !== undefined && b.port !== null && b.port !== "" ? b.port : (c.build?.type === "static" ? 80 : c.source?.type === "image" ? 80 : 3000), "Port", 1, 65535);
  if (b.health_path !== undefined) {
    if (b.health_path && !/^\/[A-Za-z0-9._~/?=&%-]{0,200}$/.test(b.health_path)) throw bad("The health check must be a path such as /health");
    c.health_path = b.health_path || undefined;
  }
  if (b.volumes !== undefined) {
    if (!Array.isArray(b.volumes) || b.volumes.length > 10) throw bad("Give at most 10 storage folders");
    c.volumes = b.volumes.map((v: any) => {
      const path = String(v?.path ?? ""), name = v?.name ? String(v.name) : slugify(path);
      if (!ABS_RE.test(path) || !SLUG_RE.test(name)) throw bad("A storage folder is a path inside the app, such as /app/data");
      return { name, path };
    });
    if (new Set(c.volumes!.map((v) => v.name)).size !== c.volumes!.length) throw bad("Two storage folders have the same name");
  }
  if (b.autodeploy !== undefined) c.autodeploy = !!b.autodeploy;
  return c;
}
function parseVars(list: unknown, cur: Record<string, Var> = {}): Record<string, Var> {
  if (!Array.isArray(list) || list.length > 200) throw bad("Variables must be a list of at most 200");
  const out: Record<string, Var> = {};
  for (const x of list as Record<string, unknown>[]) {
    const name = String(x?.name ?? "").trim();
    if (!VAR_RE.test(name)) throw bad(`"${name.slice(0, 40)}" is not a valid variable name. Use letters, digits and _`);
    const keep = x.value === null || x.value === undefined;                  // null = leave the secret as it is
    if (keep && !cur[name]) throw bad(`${name} has no value`);
    const v = keep ? cur[name].v : String(x.value);
    if (v.length > 32768 || v.includes("\u0000")) throw bad(`The value of ${name} is too long`);
    out[name] = { v, ...(x.secret ? { secret: true } : {}), ...(x.build ? { build: true } : {}) };
  }
  return out;
}

// ---- what the server must run ----
export interface SpecContainer { name: string; main: boolean; image?: string; build?: Record<string, unknown>; port?: number; env: Record<string, string>; volumes: { name: string; path: string }[]; command?: string[]; memory_mb?: number; health_path?: string }
export interface Spec { v: 1; id: string; slug: string; kind: Kind; network: string; engine?: string; containers: SpecContainer[]; compose?: { text: string; main?: string; port?: number; vars: Record<string, string> }; routes: { host: string; https: boolean }[]; git?: { url: string; branch: string; dir: string; token?: string }; backup_keep?: number }

function dbUrl(slug: string, c: Config, vars: Record<string, Var>): string {
  const e = ENGINES.find((x) => x.id === c.template)!;
  return e.url.replace("{host}", slug).replace(/\{([A-Z_]+)\}/g, (_m, k) => encodeURIComponent(vars[k]?.v ?? ""));
}
async function specOf(ctx: Ctx, db: D1Like, r: Resource, serverOverride?: Server): Promise<Spec> {
  const c = parseJsonCol<Config>(r.config, { domains: [] }), p = await unseal<Private>(ctx, r.vars_enc, r.id);
  const s = serverOverride ?? (await db.prepare("SELECT * FROM deploy_servers WHERE id=? AND tenant_id=?").bind(r.server_id, r.tenant_id).first<Server>())!;
  const url = c.domains[0] ? urlOf(s, c.domains[0]) : "";
  // {{other.NAME}} takes a variable of another resource in the same environment; {{database.URL}} is its address
  const others = new Map<string, Record<string, string>>();
  if (Object.values(p.vars).some((x) => /\{\{[a-z][a-z0-9-]*\./.test(x.v))) {
    const { results } = await db.prepare("SELECT * FROM deploy_resources WHERE env_id=? AND tenant_id=?").bind(r.env_id, r.tenant_id).all<Resource>();
    for (const o of results) {
      const oc = parseJsonCol<Config>(o.config, { domains: [] }), ov = (await unseal<Private>(ctx, o.vars_enc, o.id)).vars;
      others.set(o.slug, { ...Object.fromEntries(Object.entries(ov).map(([k, v]) => [k, v.v])), HOST: o.slug,
        URL: o.kind === "database" ? dbUrl(o.slug, oc, ov) : oc.domains[0] ? urlOf(s, oc.domains[0]) : `http://${o.slug}:${oc.port ?? 80}` });
    }
  }
  const fill = (k: string, v: string) => v.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (m, name: string) => {
    if (name === "url") return url;
    if (name === "domain") return c.domains[0] ?? "";
    const i = name.indexOf(".");
    if (i < 0) return m;
    const o = others.get(name.slice(0, i));
    if (!o) throw bad(`${k} uses "${name.slice(0, i)}", but nothing in this environment has that name`);
    const x = o[name.slice(i + 1)];
    if (x === undefined) throw bad(`${k} uses ${name}, but "${name.slice(0, i)}" has no variable with that name`);
    return x;
  });
  const vars = Object.fromEntries(Object.entries(p.vars).map(([k, x]) => [k, fill(k, x.v)]));
  const base = { v: 1 as const, id: r.id, slug: r.slug, kind: r.kind, network: `obx-${r.env_id.slice(0, 12)}`, routes: c.domains.map((host) => ({ host, https: usesHttps(s, host) })), backup_keep: c.backup?.keep ?? 7 };
  if (r.kind === "database") {
    const e = ENGINES.find((x) => x.id === c.template)!;
    return { ...base, engine: e.id, containers: [{ name: "db", main: true, image: e.versions.find((v) => v.id === c.version)?.image ?? e.image, port: e.port, env: vars, volumes: [{ name: "data", path: e.volume }], command: e.command, memory_mb: c.memory_mb }] };
  }
  if (r.kind === "service" && c.template === "compose") return { ...base, containers: [], compose: { text: c.compose!, main: c.main, port: c.port, vars } };   // the server reads the file
  if (r.kind === "service") {
    const t = TEMPLATES.find((x) => x.id === c.template)!;
    const tpl = (v: string) => v.replace(/\{host\}/g, r.slug).replace(/\{([A-Z_]+)\}/g, (_m, k) => vars[k] ?? "");
    return { ...base, containers: t.containers.map((x: CatalogContainer) => ({ name: x.name, main: !!x.main, image: x.image, port: x.port, command: x.command, volumes: x.volumes ?? [], memory_mb: x.main ? c.memory_mb : undefined,
      env: { ...Object.fromEntries(Object.entries(x.env ?? {}).map(([k, v]) => [k, tpl(v)])), ...(x.main ? vars : {}) } })) };
  }
  const git = c.source!.type === "git" ? { url: c.source!.url, branch: c.source!.branch, dir: c.source!.dir, token: p.git_token } : undefined;
  return { ...base, git, containers: [{ name: "app", main: true, port: c.port, env: { PORT: String(c.port), ...vars }, volumes: c.volumes ?? [], memory_mb: c.memory_mb, health_path: c.health_path,
    ...(c.source!.type === "image" ? { image: c.source!.image } : { build: { ...c.build, args: Object.keys(p.vars).filter((k) => p.vars[k].build) } }) }] };
}

// ---- jobs ----
const FANOUT = new Set(["deploy", "start", "stop", "restart", "remove"]);
async function queueOnServer(ctx: Ctx, db: D1Like, r: Resource, serverId: string, kind: string, actor: string, cause = "", extra: Record<string, unknown> = {}, spec?: Spec): Promise<string> {
  if (kind === "deploy" || kind === "logs") {                                 // the newest wish wins; one waiting job per server is enough
    await db.prepare("UPDATE deploy_jobs SET state='cancelled', finished_at=? WHERE resource_id=? AND server_id=? AND tenant_id=? AND kind=? AND state='queued'").bind(ctx.now, r.id, serverId, r.tenant_id, kind).run();
  }
  const id = randomId(), pv = await unseal<Private>(ctx, r.vars_enc, r.id);      // secret values are hidden in every log line
  const mask = [...Object.values(pv.vars).filter((x) => x.secret && x.v.length >= 6).map((x) => x.v), ...(pv.git_token ? [pv.git_token] : [])];
  const more: Record<string, unknown> = { ...extra };
  if (kind === "backup" || (kind === "restore" && typeof more.remote_key === "string" && more.remote_key)) {
    const remote = await remoteFor(ctx, db, r.tenant_id, kind === "backup");
    if (remote) {
      more.remote = remote;
      for (const k of [remote.access_key, remote.secret_key]) if (k.length >= 6) mask.push(k);
    }
  }
  const srv = serverId === r.server_id ? undefined : (await db.prepare("SELECT * FROM deploy_servers WHERE id=? AND tenant_id=?").bind(serverId, r.tenant_id).first<Server>()) ?? undefined;
  const s = spec ? { ...spec, routes: srv ? parseJsonCol<Config>(r.config, { domains: [] }).domains.map((host) => ({ host, https: usesHttps(srv, host) })) : spec.routes } : await specOf(ctx, db, r, srv);
  await db.prepare("INSERT INTO deploy_jobs (id, tenant_id, server_id, resource_id, kind, actor, cause, spec_enc, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .bind(id, r.tenant_id, serverId, r.id, kind, actor, cause.slice(0, 200), await seal(ctx, { spec: s, mask, ...more }, id), ctx.now).run();
  return id;
}
async function queue(ctx: Ctx, db: D1Like, r: Resource, kind: string, actor: string, cause = "", extra: Record<string, unknown> = {}, spec?: Spec): Promise<string> {
  const id = await queueOnServer(ctx, db, r, r.server_id, kind, actor, cause, extra, spec);
  if (FANOUT.has(kind)) {
    const { results: reps } = await db.prepare("SELECT server_id FROM deploy_replicas WHERE resource_id=? AND tenant_id=? AND state<>'removing'").bind(r.id, r.tenant_id).all<{ server_id: string }>();
    for (const rep of reps) {
      await queueOnServer(ctx, db, r, rep.server_id, kind, actor, cause, extra, spec);
      if (kind === "deploy") await db.prepare("UPDATE deploy_replicas SET state='starting' WHERE resource_id=? AND server_id=?").bind(r.id, rep.server_id).run();
      else if (kind === "remove") await db.prepare("UPDATE deploy_replicas SET state='removing' WHERE resource_id=? AND server_id=?").bind(r.id, rep.server_id).run();
    }
  }
  const drop = kind === "logs" ? 1 : kind === "exec" ? 20 : KEEP_JOBS;         // keep history short
  const where = kind === "logs" ? "kind='logs'" : kind === "exec" ? "kind='exec'" : "kind NOT IN ('logs','exec')";
  const { results: old } = await db.prepare(`SELECT id FROM deploy_jobs WHERE resource_id=? AND tenant_id=? AND ${where} AND state NOT IN ('queued','running') ORDER BY created_at DESC LIMIT 200 OFFSET ?`).bind(r.id, r.tenant_id, drop).all<{ id: string }>();
  for (const o of old) {
    await db.prepare("DELETE FROM deploy_logs WHERE job_id=?").bind(o.id).run();
    await db.prepare("DELETE FROM deploy_jobs WHERE id=?").bind(o.id).run();
  }
  if (!["logs", "backup", "exec"].includes(kind)) await db.prepare("UPDATE deploy_resources SET updated_at=? WHERE id=?").bind(ctx.now, r.id).run();
  return id;
}
const jobOut = (j: Job) => ({ id: j.id, resource_id: j.resource_id, server_id: j.server_id, kind: j.kind, state: j.state, actor: j.actor, cause: j.cause, error: j.error, result: parseJsonCol(j.result, {}),
  created_at: iso(j.created_at), started_at: j.started_at ? iso(j.started_at) : null, finished_at: j.finished_at ? iso(j.finished_at) : null });
const serverOut = (s: Server, now: number) => ({ id: s.id, name: s.name, domain: s.domain, https: !!s.https, facts: parseJsonCol(s.facts, {}), created_at: iso(s.created_at),
  last_seen: s.last_seen ? iso(s.last_seen) : null, joined: !!s.token_hash, online: !!s.token_hash && !!s.last_seen && now - s.last_seen < ONLINE_MS });
function replicaOut(rep: Replica, s: Server | undefined, now: number) {
  return { server_id: rep.server_id, server_name: s?.name ?? rep.server_id, online: !!s && !!s.token_hash && !!s.last_seen && now - s.last_seen < ONLINE_MS,
    state: rep.state, state_note: rep.state_note, stats: parseJsonCol(rep.stats, {}), deployed_at: rep.deployed_at ? iso(rep.deployed_at) : null };
}
function resourceOut(r: Resource, s: Server | undefined, reps: Replica[] = [], servers: Server[] = [], now = 0) {
  const { compose: _compose, ...c } = parseJsonCol<Config>(r.config, { domains: [] });      // may hold passwords: see getResource
  void _compose;
  return { id: r.id, project_id: r.project_id, env_id: r.env_id, server_id: r.server_id, kind: r.kind, name: r.name, slug: r.slug, config: c, state: r.state, state_note: r.state_note,
    stats: parseJsonCol(r.stats, {}), urls: s ? c.domains.map((d) => urlOf(s, d)) : [],
    replicas: reps.map((x) => replicaOut(x, servers.find((sv) => sv.id === x.server_id), now)),
    created_at: iso(r.created_at), deployed_at: r.deployed_at ? iso(r.deployed_at) : null };
}

export async function overview(ctx: Ctx, req: Request): Promise<Response> {
  const a = await admin(ctx, req, "deploy.read");
  await heat(a, ctx);
  const all = async <T>(q: string) => (await a.db.prepare(q).bind(a.tid).all<T>()).results;
  const [servers, projects, envs, resources, replicas, jobs, storage] = await Promise.all([
    all<Server>("SELECT * FROM deploy_servers WHERE tenant_id=? ORDER BY created_at"), all<any>("SELECT * FROM deploy_projects WHERE tenant_id=? ORDER BY name"),
    all<any>("SELECT * FROM deploy_envs WHERE tenant_id=? ORDER BY created_at"), all<Resource>("SELECT * FROM deploy_resources WHERE tenant_id=? ORDER BY created_at"),
    all<Replica>("SELECT * FROM deploy_replicas WHERE tenant_id=? ORDER BY created_at"),
    all<Job>("SELECT * FROM deploy_jobs WHERE tenant_id=? AND kind NOT IN ('logs','exec') ORDER BY created_at DESC LIMIT 60"),
    a.db.prepare("SELECT endpoint, bucket, region, prefix, enabled, updated_at FROM deploy_backup_storage WHERE tenant_id=?").bind(a.tid).first<Omit<BackupStorageRow, "tenant_id" | "creds_enc">>()]);
  return json({ servers: servers.map((s) => serverOut(s, ctx.now)), projects: projects.map((p) => ({ id: p.id, name: p.name, description: p.description })), envs: envs.map((e) => ({ id: e.id, project_id: e.project_id, name: e.name })),
    resources: resources.map((r) => resourceOut(r, servers.find((s) => s.id === r.server_id), replicas.filter((x) => x.resource_id === r.id), servers, ctx.now)), jobs: jobs.map(jobOut),
    backup_storage: storage ? { configured: true, enabled: !!storage.enabled, endpoint: storage.endpoint, bucket: storage.bucket, region: storage.region, prefix: storage.prefix, updated_at: iso(storage.updated_at) } : { configured: false, enabled: false } });
}
export async function getBackupStorage(ctx: Ctx, req: Request): Promise<Response> {
  const a = await admin(ctx, req, "deploy.read");
  const row = await a.db.prepare("SELECT * FROM deploy_backup_storage WHERE tenant_id=?").bind(a.tid).first<BackupStorageRow>();
  if (!row) return json({ configured: false, enabled: false });
  const creds = a.manage ? await unseal<BackupStorageCreds>(ctx, row.creds_enc, `backup-storage:${a.tid}`) : null;
  return json({ configured: true, enabled: !!row.enabled, endpoint: row.endpoint, bucket: row.bucket, region: row.region, prefix: row.prefix, ...(creds ? { access_key: creds.access_key } : {}), has_secret: true, updated_at: iso(row.updated_at) });
}
export async function putBackupStorage(ctx: Ctx, req: Request): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), b = (await readJson(req, 8192)) as Record<string, any>;
  const existing = await a.db.prepare("SELECT * FROM deploy_backup_storage WHERE tenant_id=?").bind(a.tid).first<BackupStorageRow>();
  const oldCreds = existing ? await unseal<BackupStorageCreds>(ctx, existing.creds_enc, `backup-storage:${a.tid}`) : null;
  const endpoint = parseEndpoint(b.endpoint);
  const bucket = String(b.bucket ?? "").trim().toLowerCase();
  if (!BUCKET_RE.test(bucket)) throw bad("Give a valid bucket name (small letters, digits, dots and dashes)");
  const region = String(b.region || "auto").trim().toLowerCase();
  if (!REGION_RE.test(region)) throw bad("That region name is not valid");
  const prefix = String(b.prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!PREFIX_RE.test(prefix)) throw bad("The folder prefix must only contain letters, digits, /, -, _ and .");
  const access_key = String(b.access_key ?? oldCreds?.access_key ?? "").trim();
  if (!/^[\x21-\x7e]{4,128}$/.test(access_key)) throw bad("Give a valid access key");
  const rawSecret = b.secret_key === undefined || b.secret_key === null || b.secret_key === "" ? oldCreds?.secret_key ?? "" : String(b.secret_key).trim();
  if (!/^[\x21-\x7e]{8,256}$/.test(rawSecret)) throw bad("Give a valid secret key");
  const enabled = b.enabled === undefined ? 1 : b.enabled ? 1 : 0;
  const creds_enc = await seal(ctx, { access_key, secret_key: rawSecret }, `backup-storage:${a.tid}`);
  await a.db.prepare("INSERT INTO deploy_backup_storage (tenant_id, endpoint, bucket, region, prefix, creds_enc, enabled, updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id) DO UPDATE SET endpoint=excluded.endpoint, bucket=excluded.bucket, region=excluded.region, prefix=excluded.prefix, creds_enc=excluded.creds_enc, enabled=excluded.enabled, updated_at=excluded.updated_at")
    .bind(a.tid, endpoint, bucket, region, prefix, creds_enc, enabled, ctx.now).run();
  await audit(ctx, a.tid, a.who, "deploy.backup_storage.update", `${bucket} (${enabled ? "on" : "off"})`, a.db);
  return json({ ok: true, configured: true, enabled: !!enabled, endpoint, bucket, region, prefix, access_key, has_secret: true });
}
export async function deleteBackupStorage(ctx: Ctx, req: Request): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage");
  await a.db.prepare("DELETE FROM deploy_backup_storage WHERE tenant_id=?").bind(a.tid).run();
  await audit(ctx, a.tid, a.who, "deploy.backup_storage.remove", "off-site storage", a.db);
  return json({ ok: true });
}
export async function catalog(ctx: Ctx, req: Request): Promise<Response> {
  await admin(ctx, req, "deploy.read");
  return json({ databases: ENGINES.map((e) => ({ id: e.id, label: e.label, about: e.about, versions: e.versions.map((v) => v.id) })),
    services: TEMPLATES.map((t) => ({ id: t.id, label: t.label, about: t.about, group: t.group, https: !!t.https, containers: t.containers.length })) });
}

// ---- servers ----
async function newCode(ctx: Ctx, a: Admin, id: string) {
  const code = newToken(a.tid, "obj");
  await a.db.prepare("UPDATE deploy_servers SET join_hash=?, join_expires=? WHERE id=? AND tenant_id=?").bind(await sha256hex(code), ctx.now + CODE_MS, id, a.tid).run();
  return { id, code, expires_at: iso(ctx.now + CODE_MS) };
}
export async function createServer(ctx: Ctx, req: Request): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), b = await readJson(req, 4096), id = randomId();
  const name = str(b.name, "Name", NAME_RE, 80);
  await a.db.prepare("INSERT INTO deploy_servers (id, tenant_id, name, created_at, created_by) VALUES (?,?,?,?,?)").bind(id, a.tid, name, ctx.now, a.who).run();
  await audit(ctx, a.tid, a.who, "deploy.server.add", name, a.db);
  return json(await newCode(ctx, a, id), 201);
}
export async function serverCode(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), s = await one<Server>(a, "deploy_servers", id, "server");
  await audit(ctx, a.tid, a.who, "deploy.server.code", s.name, a.db);
  return json(await newCode(ctx, a, id));
}
export async function patchServer(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), s = await one<Server>(a, "deploy_servers", id, "server"), b = await readJson(req, 4096);
  const name = b.name === undefined ? s.name : str(b.name, "Name", NAME_RE, 80);
  const domain = b.domain === undefined ? s.domain : String(b.domain).trim().toLowerCase().replace(/^\*\./, "");
  if (domain && domain !== "localhost" && !DOMAIN_RE.test(domain)) throw bad("That is not a domain. Example: apps.example.com");
  await a.db.prepare("UPDATE deploy_servers SET name=?, domain=?, https=? WHERE id=?").bind(name, domain, b.https === undefined ? s.https : b.https ? 1 : 0, id).run();
  await audit(ctx, a.tid, a.who, "deploy.server.update", name, a.db);
  return json({ ok: true });
}
export async function deleteServer(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), s = await one<Server>(a, "deploy_servers", id, "server");
  const n = await a.db.prepare("SELECT (SELECT COUNT(*) FROM deploy_resources WHERE server_id=?) + (SELECT COUNT(*) FROM deploy_replicas WHERE server_id=?) AS n").bind(id, id).first<{ n: number }>();
  if (n?.n) throw new HttpError(409, "in_use", `Remove the ${n.n === 1 ? "app" : `${n.n} apps`} on this server first.`);
  await a.db.prepare("DELETE FROM deploy_servers WHERE id=?").bind(id).run();
  await audit(ctx, a.tid, a.who, "deploy.server.remove", s.name, a.db);
  return json({ ok: true });
}

// ---- projects and environments ----
export async function createProject(ctx: Ctx, req: Request): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), b = await readJson(req, 4096), id = randomId(), env = randomId();
  const name = str(b.name, "Name", NAME_RE, 80);
  await a.db.prepare("INSERT INTO deploy_projects (id, tenant_id, name, description, created_at) VALUES (?,?,?,?,?)").bind(id, a.tid, name, String(b.description ?? "").slice(0, 200), ctx.now).run();
  await a.db.prepare("INSERT INTO deploy_envs (id, tenant_id, project_id, name, created_at) VALUES (?,?,?,?,?)").bind(env, a.tid, id, "production", ctx.now).run();
  await audit(ctx, a.tid, a.who, "deploy.project.add", name, a.db);
  return json({ id, env_id: env }, 201);
}
export async function patchProject(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), p = await one<{ name: string; description: string }>(a, "deploy_projects", id, "project"), b = await readJson(req, 4096);
  await a.db.prepare("UPDATE deploy_projects SET name=?, description=? WHERE id=?").bind(b.name === undefined ? p.name : str(b.name, "Name", NAME_RE, 80), b.description === undefined ? p.description : String(b.description).slice(0, 200), id).run();
  return json({ ok: true });
}
export async function deleteProject(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), p = await one<{ name: string }>(a, "deploy_projects", id, "project");
  const n = await a.db.prepare("SELECT COUNT(*) AS n FROM deploy_resources WHERE project_id=?").bind(id).first<{ n: number }>();
  if (n?.n) throw new HttpError(409, "in_use", "This project still has apps or databases. Remove those first.");
  await a.db.prepare("DELETE FROM deploy_envs WHERE project_id=?").bind(id).run();
  await a.db.prepare("DELETE FROM deploy_projects WHERE id=?").bind(id).run();
  await audit(ctx, a.tid, a.who, "deploy.project.remove", p.name, a.db);
  return json({ ok: true });
}
export async function createEnv(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), b = await readJson(req, 4096), name = String(b.name ?? "").trim().toLowerCase(), env = randomId();
  await one(a, "deploy_projects", id, "project");
  if (!SLUG_RE.test(name)) throw bad("Use small letters, digits and dashes, for example staging");
  const has = await a.db.prepare("SELECT id FROM deploy_envs WHERE project_id=? AND name=?").bind(id, name).first();
  if (has) throw new HttpError(409, "exists", `This project already has "${name}".`);
  await a.db.prepare("INSERT INTO deploy_envs (id, tenant_id, project_id, name, created_at) VALUES (?,?,?,?,?)").bind(env, a.tid, id, name, ctx.now).run();
  return json({ id: env }, 201);
}
export async function deleteEnv(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), e = await one<{ project_id: string }>(a, "deploy_envs", id, "environment");
  const n = await a.db.prepare("SELECT (SELECT COUNT(*) FROM deploy_resources WHERE env_id=?) AS r, (SELECT COUNT(*) FROM deploy_envs WHERE project_id=?) AS e").bind(id, e.project_id).first<{ r: number; e: number }>();
  if (n?.r) throw new HttpError(409, "in_use", "This environment still has apps or databases. Remove those first.");
  if ((n?.e ?? 0) < 2) throw new HttpError(409, "last_one", "A project needs at least one environment.");
  await a.db.prepare("DELETE FROM deploy_envs WHERE id=?").bind(id).run();
  return json({ ok: true });
}

// ---- resources ----
async function parseExtraServers(a: Admin, kind: Kind, primaryId: string, c: Config, raw: unknown): Promise<Server[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 10) throw bad("Choose at most 10 extra servers");
  const ids = [...new Set(raw.map(String))].filter((x) => x !== primaryId);
  if (!ids.length) return [];
  if (kind !== "app") throw bad("Only stateless apps can run on several servers");
  if (c.volumes?.length) throw bad("Apps with local storage folders stay on one server so files don't diverge. Use a database or off-site storage to run on several servers.");
  const out: Server[] = [];
  for (const sid of ids) out.push(await one<Server>(a, "deploy_servers", sid, "server"));
  return out;
}
async function setDomains(a: Admin, serverIds: string[], rid: string, domains: string[]) {
  for (const serverId of serverIds) {
    for (const d of domains) {
      const o = await a.db.prepare("SELECT resource_id FROM deploy_domains WHERE server_id=? AND domain=?").bind(serverId, d).first<{ resource_id: string }>();
      if (o && o.resource_id !== rid) throw new HttpError(409, "domain_in_use", `${d} is already used by another app on this server.`);
    }
  }
  await a.db.prepare("DELETE FROM deploy_domains WHERE resource_id=?").bind(rid).run();
  for (const serverId of serverIds)
    for (const d of domains)
      await a.db.prepare("INSERT INTO deploy_domains (server_id, domain, tenant_id, resource_id) VALUES (?,?,?,?)").bind(serverId, d, a.tid, rid).run();
}
export async function createResource(ctx: Ctx, req: Request): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), b = (await readJson(req, 256 * 1024)) as Record<string, any>;
  const kind = b.kind as Kind;
  if (!["app", "database", "service"].includes(kind)) throw bad("kind must be app, database or service");
  const env = await one<{ id: string; project_id: string; name: string }>(a, "deploy_envs", b.env_id, "environment");
  const srv = await one<Server>(a, "deploy_servers", b.server_id, "server");
  const name = str(b.name, "Name", NAME_RE, 80), id = randomId();
  const c = parseConfig(kind, b);
  const extras = await parseExtraServers(a, kind, srv.id, c, b.extra_server_ids);
  let slug = slugify(name);
  for (let n = 2; await a.db.prepare("SELECT id FROM deploy_resources WHERE env_id=? AND slug=?").bind(env.id, slug).first(); n++) slug = `${slugify(name)}-${n}`;
  if (kind !== "database" && !c.domains.length && srv.domain) {
    const base = env.name === "production" ? slug : `${slug}-${env.name}`;
    let d = `${base}.${srv.domain}`;
    for (let n = 2; await a.db.prepare("SELECT 1 AS x FROM deploy_domains WHERE server_id=? AND domain=?").bind(srv.id, d).first(); n++) d = `${base}-${n}.${srv.domain}`;
    c.domains = [d];
  }
  const p: Private = { vars: b.vars ? parseVars(b.vars) : {} };
  if (typeof b.git_token === "string" && b.git_token) { if (!/^[\x21-\x7e]{4,400}$/.test(b.git_token)) throw bad("That access token is not valid"); p.git_token = b.git_token; }
  const defaults = kind === "database" ? ENGINES.find((e) => e.id === c.template)!.env : kind === "service" ? TEMPLATES.find((t) => t.id === c.template)?.vars ?? {} : {};
  for (const [k, v] of Object.entries(defaults)) if (!p.vars[k]) p.vars[k] = v === "{{secret}}" ? { v: secret(), secret: true } : { v };
  if (kind === "database") c.backup ??= { every_hours: 24, keep: 7 };
  if (kind === "app") c.autodeploy ??= c.source?.type === "git";
  await setDomains(a, [srv.id, ...extras.map((x) => x.id)], id, c.domains);
  await a.db.prepare("INSERT INTO deploy_resources (id, tenant_id, project_id, env_id, server_id, kind, name, slug, config, vars_enc, hook_enc, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(id, a.tid, env.project_id, env.id, srv.id, kind, name, slug, JSON.stringify(c), await seal(ctx, p, id), await seal(ctx, secret(32), id), ctx.now, ctx.now).run();
  for (const ex of extras)
    await a.db.prepare("INSERT INTO deploy_replicas (resource_id, server_id, tenant_id, state, created_at) VALUES (?,?,?,?,?)").bind(id, ex.id, a.tid, "new", ctx.now).run();
  await audit(ctx, a.tid, a.who, "deploy.create", `${kind} ${name}${extras.length ? ` (${extras.length + 1} servers)` : ""}`, a.db);
  const r = await one<Resource>(a, "deploy_resources", id, "app");
  let job: string | null = null;
  if (b.deploy !== false) {
    try { job = await queue(ctx, a.db, r, "deploy", a.who, "First deployment"); }
    catch (e) {                                                                  // e.g. a variable that points at nothing: undo, so the form can be corrected
      await a.db.prepare("DELETE FROM deploy_replicas WHERE resource_id=?").bind(id).run();
      await a.db.prepare("DELETE FROM deploy_domains WHERE resource_id=?").bind(id).run();
      await a.db.prepare("DELETE FROM deploy_resources WHERE id=?").bind(id).run();
      throw e;
    }
    await a.db.prepare("UPDATE deploy_resources SET state='starting' WHERE id=?").bind(id).run();
  }
  return json({ id, slug, job_id: job, domains: c.domains, extra_server_ids: extras.map((x) => x.id) }, 201);
}
export async function getResource(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.read"), r = await one<Resource>(a, "deploy_resources", id, "app");
  await heat(a, ctx);
  const s = await one<Server>(a, "deploy_servers", r.server_id, "server"), p = await unseal<Private>(ctx, r.vars_enc, r.id);
  const [{ results: jobs }, { results: reps }, { results: servers }] = await Promise.all([
    a.db.prepare("SELECT * FROM deploy_jobs WHERE resource_id=? AND tenant_id=? AND kind NOT IN ('logs','exec') ORDER BY created_at DESC LIMIT 40").bind(id, a.tid).all<Job>(),
    a.db.prepare("SELECT * FROM deploy_replicas WHERE resource_id=? AND tenant_id=? ORDER BY created_at").bind(id, a.tid).all<Replica>(),
    a.db.prepare("SELECT * FROM deploy_servers WHERE tenant_id=?").bind(a.tid).all<Server>(),
  ]);
  return json({ ...resourceOut(r, s, reps, servers, ctx.now), server: serverOut(s, ctx.now), vars: Object.entries(p.vars).map(([name, x]) => ({ name, value: x.secret ? null : x.v, secret: !!x.secret, build: !!x.build })),
    has_git_token: !!p.git_token, compose: a.manage ? parseJsonCol<Config>(r.config, { domains: [] }).compose ?? null : null, hook_path: `/v1/hooks/${a.tid}/${r.id}`, jobs: jobs.map(jobOut) });
}
export async function patchResource(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), r = await one<Resource>(a, "deploy_resources", id, "app"), b = (await readJson(req, 64 * 1024)) as Record<string, any>;
  const c = parseConfig(r.kind, b, parseJsonCol<Config>(r.config, { domains: [] }));
  const p = await unseal<Private>(ctx, r.vars_enc, r.id);
  if (b.git_token !== undefined) { if (b.git_token && !/^[\x21-\x7e]{4,400}$/.test(String(b.git_token))) throw bad("That access token is not valid"); p.git_token = b.git_token || undefined; }
  const { results: curReps } = await a.db.prepare("SELECT * FROM deploy_replicas WHERE resource_id=? AND tenant_id=?").bind(id, a.tid).all<Replica>();
  if (c.volumes?.length && curReps.length && b.extra_server_ids === undefined)
    throw bad("Remove extra servers before adding local storage folders.");
  let nextServerIds = [r.server_id, ...curReps.filter((x) => x.state !== "removing").map((x) => x.server_id)];
  if (b.extra_server_ids !== undefined) {
    const extras = await parseExtraServers(a, r.kind, r.server_id, c, b.extra_server_ids);
    const wantIds = new Set(extras.map((x) => x.id));
    const curIds = new Set(curReps.map((x) => x.server_id));
    nextServerIds = [r.server_id, ...extras.map((x) => x.id)];
    await setDomains(a, nextServerIds, id, c.domains);
    for (const ex of extras) {
      if (!curIds.has(ex.id))
        await a.db.prepare("INSERT INTO deploy_replicas (resource_id, server_id, tenant_id, state, created_at) VALUES (?,?,?,?,?)").bind(id, ex.id, a.tid, "new", ctx.now).run();
    }
    for (const rep of curReps) {
      if (!wantIds.has(rep.server_id)) {
        const rs = await a.db.prepare("SELECT * FROM deploy_servers WHERE id=? AND tenant_id=?").bind(rep.server_id, a.tid).first<Server>();
        if (rs?.token_hash) {
          await a.db.prepare("UPDATE deploy_replicas SET state='removing' WHERE resource_id=? AND server_id=?").bind(id, rep.server_id).run();
          await queueOnServer(ctx, a.db, r, rep.server_id, "remove", a.who, "Removed from this server", { delete_data: false });
        } else {
          await a.db.prepare("DELETE FROM deploy_replicas WHERE resource_id=? AND server_id=?").bind(id, rep.server_id).run();
        }
      }
    }
  } else if (b.domains !== undefined) {
    await setDomains(a, nextServerIds, id, c.domains);
  }
  await a.db.prepare("UPDATE deploy_resources SET name=?, config=?, vars_enc=?, updated_at=? WHERE id=?")
    .bind(b.name === undefined ? r.name : str(b.name, "Name", NAME_RE, 80), JSON.stringify(c), await seal(ctx, p, id), ctx.now, id).run();
  await audit(ctx, a.tid, a.who, "deploy.update", `${r.name}: ${Object.keys(b).join(", ")}`, a.db);
  return json({ ok: true });
}
export async function putVars(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), r = await one<Resource>(a, "deploy_resources", id, "app"), b = await readJson(req, 512 * 1024);
  const p = await unseal<Private>(ctx, r.vars_enc, r.id);
  p.vars = parseVars(b.vars, p.vars);
  await a.db.prepare("UPDATE deploy_resources SET vars_enc=?, updated_at=? WHERE id=?").bind(await seal(ctx, p, id), ctx.now, id).run();
  await audit(ctx, a.tid, a.who, "deploy.variables", `${r.name}: ${Object.keys(p.vars).length} variables`, a.db);
  return json({ ok: true });
}
export async function secrets(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), r = await one<Resource>(a, "deploy_resources", id, "app"), p = await unseal<Private>(ctx, r.vars_enc, r.id);
  await audit(ctx, a.tid, a.who, "deploy.secrets.view", r.name, a.db);
  return json({ vars: Object.fromEntries(Object.entries(p.vars).filter(([, x]) => x.secret).map(([k, x]) => [k, x.v])), hook_secret: await unseal<string>(ctx, r.hook_enc, r.id),
    url: r.kind === "database" ? dbUrl(r.slug, parseJsonCol<Config>(r.config, { domains: [] }), p.vars) : null });
}
export async function deleteResource(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.manage"), r = await one<Resource>(a, "deploy_resources", id, "app"), b = await readJson(req, 4096);
  if (b.confirm !== r.name) throw new HttpError(400, "confirmation_required", "Type the name to confirm.");
  const s = await one<Server>(a, "deploy_servers", r.server_id, "server");
  await audit(ctx, a.tid, a.who, "deploy.remove", `${r.name}${b.delete_data ? " with its data" : ""}`, a.db);
  await a.db.prepare("UPDATE deploy_jobs SET state='cancelled', finished_at=? WHERE resource_id=? AND state='queued'").bind(ctx.now, id).run();
  if (!s.token_hash || b.forget) { await forget(a.db, id); return json({ ok: true, removed: true }); }     // the server is gone: only the record is removed
  const job = await queue(ctx, a.db, r, "remove", a.who, "", { delete_data: !!b.delete_data });
  await a.db.prepare("UPDATE deploy_resources SET state='removing' WHERE id=?").bind(id).run();
  return json({ ok: true, removed: false, job_id: job });
}
async function forget(db: D1Like, id: string) {
  await db.prepare("DELETE FROM deploy_logs WHERE job_id IN (SELECT id FROM deploy_jobs WHERE resource_id=?)").bind(id).run();
  for (const t of ["deploy_jobs", "deploy_domains", "deploy_replicas"]) await db.prepare(`DELETE FROM ${t} WHERE resource_id=?`).bind(id).run();
  await db.prepare("DELETE FROM deploy_resources WHERE id=?").bind(id).run();
}
const ACTIONS: Record<string, Cap> = { deploy: "deploy.operate", restart: "deploy.operate", start: "deploy.operate", stop: "deploy.operate", logs: "deploy.operate", backup: "deploy.operate", rollback: "deploy.manage", restore: "deploy.manage", exec: "deploy.manage" };
export async function action(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const b = (await readJson(req, 8192)) as Record<string, any>, act = String(b.action), cap = Object.hasOwn(ACTIONS, act) ? ACTIONS[act] : null;
  if (!cap) throw bad("Unknown action");
  const a = await admin(ctx, req, cap), r = await one<Resource>(a, "deploy_resources", id, "app");
  await heat(a, ctx);
  if (r.state === "removing") throw new HttpError(409, "removing", "This is being removed.");
  let kind = act, cause = "", extra: Record<string, unknown> = {}, spec: Spec | undefined;
  if (act === "rollback") {
    const j = await one<Job>(a, "deploy_jobs", b.job, "deployment"), res = parseJsonCol<{ image?: string; commit?: string }>(j.result, {});
    if (j.resource_id !== id || j.kind !== "deploy" || j.state !== "done" || !res.image) throw bad("That version can't be brought back");
    spec = (await unseal<{ spec: Spec }>(ctx, j.spec_enc, j.id)).spec;
    const m = spec.containers.find((x) => x.main);
    if (!m) throw bad("A Compose app can't go back by itself: put the earlier file back in Settings and deploy");
    m.image = res.image; delete m.build; delete spec.git;
    spec.routes = (await specOf(ctx, a.db, r)).routes;                           // the old version, at today's web addresses
    kind = "deploy"; cause = `Back to the version of ${iso(j.created_at).slice(0, 16).replace("T", " ")}`; extra = { commit: res.commit };
  } else if (act === "restore") {
    const j = await one<Job>(a, "deploy_jobs", b.job, "backup"), res = parseJsonCol<{ file?: string; remote_key?: string }>(j.result, {});
    if (j.resource_id !== id || j.kind !== "backup" || j.state !== "done" || !res.file) throw bad("That backup can't be restored");
    if (b.confirm !== r.name) throw new HttpError(400, "confirmation_required", "Type the name to confirm.");
    extra = { file: res.file, ...(res.remote_key ? { remote_key: res.remote_key } : {}) };
  } else if (act === "logs") extra = { lines: 400 };
  else if (act === "exec") {
    const command = typeof b.command === "string" ? b.command.trim() : "";
    if (!command || command.length > 2000 || command.includes("\u0000")) throw bad("Type a command to run inside the container");
    const container = b.container ? String(b.container).trim() : "";
    if (container && !CONTAINER_RE.test(container)) throw bad("That container name is not valid");
    const cwd = b.cwd ? String(b.cwd).trim() : "/";
    if (!CWD_RE.test(cwd)) throw bad("The folder path must start with /");
    extra = { command, cwd, ...(container ? { container } : {}) };
  }
  if (act !== "logs") await audit(ctx, a.tid, a.who, `deploy.${act}`, act === "exec" && extra.container ? `${r.name}/${extra.container}` : r.name, a.db);
  const job = await queue(ctx, a.db, r, kind, a.who, cause, extra, spec);
  if (kind === "deploy") await a.db.prepare("UPDATE deploy_resources SET state='starting' WHERE id=?").bind(id).run();
  return json({ job_id: job }, 202);
}
export async function getJob(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.operate"), j = await one<Job>(a, "deploy_jobs", id, "job");
  await heat(a, ctx);
  const after = Number(new URL(req.url).searchParams.get("after") ?? -1);
  const { results } = await a.db.prepare("SELECT seq, at, text FROM deploy_logs WHERE job_id=? AND seq>? ORDER BY seq LIMIT 500").bind(id, Number.isFinite(after) ? after : -1).all<{ seq: number; at: number; text: string }>();
  return json({ ...jobOut(j), log: results.map((l) => ({ seq: l.seq, at: iso(l.at), text: l.text })) });
}
export async function cancelJob(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const a = await admin(ctx, req, "deploy.operate"), j = await one<Job>(a, "deploy_jobs", id, "job");
  if (!["queued", "running"].includes(j.state)) throw new HttpError(409, "finished", "This has already finished.");
  await a.db.prepare("UPDATE deploy_jobs SET state='cancelled', finished_at=?, error='Stopped by you' WHERE id=?").bind(ctx.now, id).run();
  await a.db.prepare("UPDATE deploy_resources SET state=CASE WHEN deployed_at IS NULL THEN 'new' ELSE 'running' END WHERE id=? AND state='starting'").bind(j.resource_id).run();
  await audit(ctx, a.tid, a.who, "deploy.cancel", j.kind, a.db);
  return json({ ok: true });
}

// ---- push from Git (GitHub, Forgejo, Gitea: signed body; GitLab: token header) ----
export async function gitHook(ctx: Ctx, req: Request, tid: string, rid: string): Promise<Response> {
  await checkRateLimit(ctx, `hook:${rid.slice(0, 32)}`, `hook:${rid.slice(0, 32)}`, 60, 60);
  const nope = new HttpError(404, "not_found");
  if (!HEXID.test(tid) || !HEXID.test(rid)) throw nope;
  let db: D1Like; try { ({ db } = await tenantDbById(ctx, tid)); } catch { throw nope; }
  const r = await db.prepare("SELECT * FROM deploy_resources WHERE id=? AND tenant_id=?").bind(rid, tid).first<Resource>();
  if (!r) throw nope;
  const body = await req.text(), key = await unseal<string>(ctx, r.hook_enc, r.id);
  const sig = req.headers.get("x-hub-signature-256") ?? (req.headers.get("x-gitea-signature") ? `sha256=${req.headers.get("x-gitea-signature")}` : null), tok = req.headers.get("x-gitlab-token");
  let ok = false;
  if (sig) {
    const k = await crypto.subtle.importKey("raw", utf8(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    ok = timingSafeEqual(utf8(sig), utf8(`sha256=${hex(new Uint8Array(await crypto.subtle.sign("HMAC", k, utf8(body))))}`));
  } else if (tok) ok = timingSafeEqual(utf8(tok), utf8(key));
  if (!ok) throw new HttpError(401, "bad_signature");
  let p: any = {}; try { p = JSON.parse(body); } catch { throw new HttpError(400, "bad_json", "choose application/json as the content type"); }
  const c = parseJsonCol<Config>(r.config, { domains: [] });
  if (!c.autodeploy || c.source?.type !== "git") return json({ ok: true, deployed: false, why: "automatic deployment is off" });
  if (p?.ref !== `refs/heads/${c.source.branch}`) return json({ ok: true, deployed: false, why: "another branch" });
  if (r.state === "removing") return json({ ok: true, deployed: false, why: "being removed" });
  const msg = String(p?.head_commit?.message ?? p?.commits?.at?.(-1)?.message ?? "New commit").split("\n")[0].slice(0, 120);
  const job = await queue(ctx, db, r, "deploy", "git", msg);
  await db.prepare("UPDATE deploy_resources SET state='starting' WHERE id=?").bind(rid).run();
  await audit(ctx, tid, "git", "deploy.deploy", r.name, db);
  return json({ ok: true, deployed: true, job_id: job }, 202);
}

// ---- the agent on the server ----
const FACTS: Record<string, "s" | "n"> = { version: "s", hostname: "s", os: "s", arch: "s", podman: "s", cpus: "n", load: "n", cpu_pct: "n", mem_total: "n", mem_used: "n", disk_total: "n", disk_used: "n", uptime: "n", http_port: "n", https_port: "n", proxy_error: "s" };
function cleanFacts(v: unknown): Record<string, string | number> {
  const out: Record<string, string | number> = {}, o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  for (const [k, t] of Object.entries(FACTS)) if (t === "s" ? typeof o[k] === "string" : Number.isFinite(o[k])) out[k] = t === "s" ? (o[k] as string).slice(0, 120) : (o[k] as number);
  return out;
}
export async function agentJoin(ctx: Ctx, req: Request): Promise<Response> {
  const ip = req.headers.get("cf-connecting-ip") ?? "-";
  await checkRateLimit(ctx, `ip:${ip}`, `agentjoin:${ip}`, 20, 600);
  const b = await readJson(req, 16 * 1024), m = /^obj_([0-9a-f]{32})_[0-9a-f]{48}$/.exec(String(b.code ?? ""));
  const no = new HttpError(403, "bad_code", "This install code is wrong, used or expired. Make a new one in Cloud.");
  if (!m) throw no;
  let db: D1Like; try { ({ db } = await tenantDbById(ctx, m[1])); } catch { throw no; }
  const s = await db.prepare("SELECT * FROM deploy_servers WHERE tenant_id=? AND join_hash=? AND join_expires>?").bind(m[1], await sha256hex(String(b.code)), ctx.now).first<Server>();
  if (!s) throw no;
  const token = newToken(m[1], "obs");
  let domain = s.domain;
  if (!domain) domain = ip === "::1" || ip.startsWith("127.") ? "localhost" : /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? `${ip.replace(/\./g, "-")}.sslip.io` : "";
  const r = await db.prepare("UPDATE deploy_servers SET token_hash=?, join_hash=NULL, join_expires=NULL, last_seen=?, facts=?, domain=? WHERE id=? AND join_hash IS NOT NULL")
    .bind(await sha256hex(token), ctx.now, JSON.stringify(cleanFacts(b.facts)), domain, s.id).run();
  if (!r.meta.changes) throw no;
  await audit(ctx, m[1], `server ${s.name}`, "deploy.server.join", s.name, db);
  return json({ token, server_id: s.id, name: s.name }, 201);
}
async function agent(ctx: Ctx, req: Request): Promise<{ db: D1Like; s: Server }> {
  const no = new HttpError(401, "bad_token");
  const tok = /^Bearer (obs_([0-9a-f]{32})_[0-9a-f]{48})$/.exec(req.headers.get("authorization") ?? "");
  if (!tok) throw no;
  let db: D1Like; try { ({ db } = await tenantDbById(ctx, tok[2])); } catch { throw no; }
  const s = await db.prepare("SELECT * FROM deploy_servers WHERE tenant_id=? AND token_hash=?").bind(tok[2], await sha256hex(tok[1])).first<Server>();
  if (!s) throw no;
  return { db, s };
}
const LANES: Record<string, string> = { build: "'deploy'", data: "'backup','restore'", quick: "'start','stop','restart','remove','logs','exec'" };
export async function agentPoll(ctx: Ctx, req: Request): Promise<Response> {
  const { db, s } = await agent(ctx, req), b = (await readJson(req, 512 * 1024)) as Record<string, any>;
  await db.prepare("UPDATE deploy_servers SET last_seen=?, facts=? WHERE id=?").bind(ctx.now, JSON.stringify(cleanFacts(b.facts)), s.id).run();
  if (b.fresh) await db.prepare("UPDATE deploy_jobs SET state='failed', error='The server restarted while this was running', finished_at=? WHERE server_id=? AND state='running'").bind(ctx.now, s.id).run();
  if (Array.isArray(b.resources)) for (const x of b.resources.slice(0, 500)) {
    if (!HEXID.test(String(x?.id)) || !["running", "starting", "stopped", "failed"].includes(x.state)) continue;
    const containers = Array.isArray(x.containers) ? x.containers.map(String).filter((c: string) => CONTAINER_RE.test(c)).slice(0, 20) : undefined;
    const statsJson = JSON.stringify({ cpu_pct: Number(x.cpu_pct) || 0, mem: Number(x.mem) || 0, ...(containers?.length ? { containers } : {}) });
    const note = String(x.note ?? "").slice(0, 200);
    await db.prepare("UPDATE deploy_resources SET state=?, state_note=?, stats=? WHERE id=? AND server_id=? AND state<>'removing' AND NOT EXISTS (SELECT 1 FROM deploy_jobs j WHERE j.resource_id=deploy_resources.id AND j.server_id=deploy_resources.server_id AND j.kind IN ('deploy','start','stop','restart','restore') AND j.state IN ('queued','running'))")
      .bind(x.state, note, statsJson, x.id, s.id).run();
    await db.prepare("UPDATE deploy_replicas SET state=?, state_note=?, stats=? WHERE resource_id=? AND server_id=? AND state<>'removing' AND NOT EXISTS (SELECT 1 FROM deploy_jobs j WHERE j.resource_id=deploy_replicas.resource_id AND j.server_id=deploy_replicas.server_id AND j.kind IN ('deploy','start','stop','restart','restore') AND j.state IN ('queued','running'))")
      .bind(x.state, note, statsJson, x.id, s.id).run();
  }
  if (Math.floor((s.last_seen ?? 0) / MIN) !== Math.floor(ctx.now / MIN)) await everyMinute(ctx, db, s);
  const jobs: unknown[] = [];
  for (const lane of Array.isArray(b.lanes) ? b.lanes : []) {
    if (!Object.hasOwn(LANES, lane)) continue;
    // jobs of one app on one server run in order, while different servers run their replicas in parallel
    const j = await db.prepare(`SELECT * FROM deploy_jobs WHERE server_id=? AND state='queued' AND kind IN (${LANES[lane]}) AND NOT EXISTS (SELECT 1 FROM deploy_jobs o WHERE o.resource_id=deploy_jobs.resource_id AND o.server_id=deploy_jobs.server_id AND deploy_jobs.kind<>'logs' AND o.kind<>'logs' AND o.id<>deploy_jobs.id AND (o.state='running' OR (o.state='queued' AND o.created_at<deploy_jobs.created_at))) ORDER BY created_at LIMIT 1`).bind(s.id).first<Job>();
    if (!j) continue;
    const got = await db.prepare("UPDATE deploy_jobs SET state='running', started_at=?, touched_at=? WHERE id=? AND state='queued'").bind(ctx.now, ctx.now, j.id).run();
    if (got.meta.changes) jobs.push({ id: j.id, kind: j.kind, lane, ...(await unseal<object>(ctx, j.spec_enc, j.id)) });
  }
  return json({ jobs, wait: jobs.length ? 0.5 : s.hot_until > ctx.now ? 1.2 : 6 });
}
async function everyMinute(ctx: Ctx, db: D1Like, s: Server) {
  await db.prepare("UPDATE deploy_jobs SET state='failed', error='The server stopped reporting', finished_at=? WHERE server_id=? AND state='running' AND touched_at<?").bind(ctx.now, s.id, ctx.now - STUCK_MS).run();
  const { results } = await db.prepare("SELECT * FROM deploy_resources WHERE server_id=? AND state='running' AND deployed_at IS NOT NULL").bind(s.id).all<Resource>();
  for (const r of results) {
    const every = parseJsonCol<Config>(r.config, { domains: [] }).backup?.every_hours;
    if (!every) continue;
    const last = await db.prepare("SELECT MAX(created_at) AS at FROM deploy_jobs WHERE resource_id=? AND kind='backup'").bind(r.id).first<{ at: number | null }>();
    if (ctx.now - Math.max(last?.at ?? 0, r.deployed_at ?? 0) >= every * HOUR) await queue(ctx, db, r, "backup", "schedule", "Automatic");
  }
}
export async function agentLog(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const { db, s } = await agent(ctx, req), b = await readJson(req, 512 * 1024);
  const j = await db.prepare("SELECT * FROM deploy_jobs WHERE id=? AND server_id=?").bind(id, s.id).first<Job>();
  if (!j) throw new HttpError(404, "not_found");
  const text = typeof b.text === "string" ? b.text.slice(0, LOG_CHUNK) : "", seq = Number(b.seq);
  if (text && Number.isInteger(seq) && seq >= 0 && seq < LOG_CHUNKS) await db.prepare("INSERT OR IGNORE INTO deploy_logs (job_id, seq, tenant_id, at, text) VALUES (?,?,?,?,?)").bind(id, seq, s.tenant_id, ctx.now, text).run();
  await db.prepare("UPDATE deploy_jobs SET touched_at=? WHERE id=?").bind(ctx.now, id).run();
  return json({ cancelled: j.state === "cancelled" });
}
export async function agentDone(ctx: Ctx, req: Request, id: string): Promise<Response> {
  const { db, s } = await agent(ctx, req), b = (await readJson(req, 64 * 1024)) as Record<string, any>;
  const j = await db.prepare("SELECT * FROM deploy_jobs WHERE id=? AND server_id=?").bind(id, s.id).first<Job>();
  if (!j) throw new HttpError(404, "not_found");
  const ok = b.ok === true, res: Record<string, unknown> = {};
  for (const k of ["image", "commit", "commit_message", "file", "remote_key", "remote_bucket", "cwd"]) if (typeof b.result?.[k] === "string") res[k] = b.result[k].slice(0, 300);
  if (Number.isFinite(b.result?.size)) res.size = b.result.size;
  if (Number.isInteger(b.result?.exit_code)) res.exit_code = b.result.exit_code;
  if (j.state === "running") await db.prepare("UPDATE deploy_jobs SET state=?, error=?, result=?, finished_at=? WHERE id=?").bind(ok ? "done" : "failed", String(b.error ?? "").slice(0, 500), JSON.stringify(res), ctx.now, id).run();
  const r = await db.prepare("SELECT * FROM deploy_resources WHERE id=?").bind(j.resource_id).first<Resource>();
  if (!r) return json({ ok: true });
  const isReplica = j.server_id !== r.server_id;
  if (isReplica) {
    if (j.kind === "remove") {
      if (ok) {
        await db.prepare("DELETE FROM deploy_replicas WHERE resource_id=? AND server_id=?").bind(r.id, j.server_id).run();
        if (r.state === "removing") {
          const left = await db.prepare("SELECT COUNT(*) AS n FROM deploy_jobs WHERE resource_id=? AND kind='remove' AND state IN ('queued','running')").bind(r.id).first<{ n: number }>();
          if (!left?.n) await forget(db, r.id);
        }
      } else {
        await db.prepare("UPDATE deploy_replicas SET state='failed', state_note=? WHERE resource_id=? AND server_id=?").bind("Removing did not work", r.id, j.server_id).run();
      }
    } else if (j.kind === "deploy") {
      if (ok) await db.prepare("UPDATE deploy_replicas SET state='running', state_note='', deployed_at=? WHERE resource_id=? AND server_id=?").bind(ctx.now, r.id, j.server_id).run();
      else if (j.state === "running") {
        await db.prepare("UPDATE deploy_replicas SET state=?, state_note=? WHERE resource_id=? AND server_id=?").bind(b.old_still_runs ? "running" : "failed", b.old_still_runs ? "The last deployment failed. The version before it is still running." : String(b.error ?? "").slice(0, 200), r.id, j.server_id).run();
        await audit(ctx, s.tenant_id, `server ${s.name}`, "deploy.failed", r.name, db);
      }
    } else if (ok && ["start", "restart"].includes(j.kind)) await db.prepare("UPDATE deploy_replicas SET state='running', state_note='' WHERE resource_id=? AND server_id=?").bind(r.id, j.server_id).run();
    else if (ok && j.kind === "stop") await db.prepare("UPDATE deploy_replicas SET state='stopped', state_note='' WHERE resource_id=? AND server_id=?").bind(r.id, j.server_id).run();
    return json({ ok: true });
  }
  if (j.kind === "remove") {
    if (ok) {
      const left = await db.prepare("SELECT COUNT(*) AS n FROM deploy_jobs WHERE resource_id=? AND kind='remove' AND state IN ('queued','running')").bind(r.id).first<{ n: number }>();
      if (!left?.n) await forget(db, r.id);
    } else await db.prepare("UPDATE deploy_resources SET state='failed', state_note=? WHERE id=?").bind("Removing did not work", r.id).run();
  } else if (j.kind === "deploy") {
    if (ok) await db.prepare("UPDATE deploy_resources SET state='running', state_note='', deployed_at=? WHERE id=?").bind(ctx.now, r.id).run();
    else if (j.state === "running") {
      await db.prepare("UPDATE deploy_resources SET state=?, state_note=? WHERE id=?").bind(b.old_still_runs ? "running" : "failed", b.old_still_runs ? "The last deployment failed. The version before it is still running." : String(b.error ?? "").slice(0, 200), r.id).run();
      await audit(ctx, s.tenant_id, `server ${s.name}`, "deploy.failed", r.name, db);
    }
  } else if (ok && ["start", "restart", "restore"].includes(j.kind)) await db.prepare("UPDATE deploy_resources SET state='running', state_note='' WHERE id=?").bind(r.id).run();
  else if (ok && j.kind === "stop") await db.prepare("UPDATE deploy_resources SET state='stopped', state_note='' WHERE id=?").bind(r.id).run();
  else if (!ok && j.kind === "backup") await audit(ctx, s.tenant_id, `server ${s.name}`, "deploy.backup.failed", r.name, db);
  return json({ ok: true });
}

export const DEPLOY_TABLES = ["deploy_logs", "deploy_jobs", "deploy_domains", "deploy_replicas", "deploy_resources", "deploy_envs", "deploy_projects", "deploy_servers", "deploy_backup_storage"];
