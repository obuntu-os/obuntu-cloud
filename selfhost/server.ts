// Self-hosted Obuntu console: the SAME Worker code (src/web.ts + src/index.ts) on Node with SQLite.
//   node selfhost/server.ts            configuration comes from environment variables (see docs/OBUNTU-CLOUD.md)
// Binds to loopback by default; put HTTPS in front (TLS_CERT/TLS_KEY here, a reverse proxy, or obuntu-tunnel).
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import { createHash } from "node:crypto";
import { readFileSync, statSync, existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { openDb } from "./d1.ts";
import { makeDirAuth } from "./dirauth.ts";
import { handleWeb, type WebCtx, type WebEnv } from "../src/web.ts";
import { renewExpiring } from "../src/policy.ts";
import { checkHeldRollouts } from "../src/rollout.ts";
import { pruneExpiredArchives } from "../src/archive.ts";
import { pruneStaleState } from "../src/maintenance.ts";
import type { R2BucketLike } from "../src/types.ts";

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8" };

export interface ServerCfg {
  db: string; publicDir: string; migrations: string; masterKeyFile: string; publicUrl: string;
  tenantDbs?: Record<string, string>; evidenceDir?: string;
  listen?: string; port?: number; tlsCert?: string; tlsKey?: string; trustProxy?: "none" | "cloudflare" | "xff";
  env?: Partial<WebEnv>; dirAuth?: WebCtx["dirAuth"]; http?: WebCtx["http"];
}

function fsBucket(rootDir: string): R2BucketLike {
  const baseDir = resolve(rootDir);
  const safePath = (key: string) => {
    const full = normalize(join(baseDir, key));
    if (full !== baseDir && !full.startsWith(baseDir + sep)) throw new Error("invalid bucket key");
    return full;
  };
  return {
    async put(key, value) {
      const p = safePath(key);
      mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
      writeFileSync(p, typeof value === "string" ? value : Buffer.from(value), { mode: 0o600 });
    },
    async get(key) {
      const p = safePath(key);
      if (!existsSync(p)) return null;
      const buf = readFileSync(p, "utf8");
      return { async text() { return buf; } };
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) rmSync(safePath(k), { force: true });
    },
  };
}

export function cfgFromEnv(e: NodeJS.ProcessEnv): ServerCfg {
  const need = (k: string) => { const v = e[k]; if (!v) throw new Error(`${k} is not set`); return v; };
  const here = resolve(import.meta.dirname, "..");
  const realm = e.DIRECTORY_REALM;
  const tenantDbs = e.OBUNTU_CONSOLE_TENANT_DBS ? (JSON.parse(e.OBUNTU_CONSOLE_TENANT_DBS) as Record<string, string>) : undefined;
  return {
    db: need("OBUNTU_CONSOLE_DB"), masterKeyFile: need("OBUNTU_CONSOLE_MASTER_KEY_FILE"), publicUrl: need("PUBLIC_URL"),
    publicDir: e.OBUNTU_CONSOLE_PUBLIC ?? join(here, "console/public"), migrations: e.OBUNTU_CONSOLE_MIGRATIONS ?? join(here, "migrations"),
    tenantDbs, evidenceDir: e.OBUNTU_CONSOLE_EVIDENCE_DIR, listen: e.LISTEN ?? "127.0.0.1", port: Number(e.PORT ?? 8787), tlsCert: e.TLS_CERT, tlsKey: e.TLS_KEY,
    trustProxy: (e.TRUST_PROXY as ServerCfg["trustProxy"]) ?? "none",
    env: { OIDC_ISSUERS: e.OIDC_ISSUERS ?? "[]", OIDC_CLIENT_SECRET: e.OIDC_CLIENT_SECRET, CONSOLE_ISSUER: e.CONSOLE_ISSUER,
      DIRECTORY_REALM: realm, DIRECTORY_ROLES: e.DIRECTORY_ROLES, DIRECTORY_TENANT: e.DIRECTORY_TENANT, ALLOW_SIGNUP: "0" },
    dirAuth: realm ? makeDirAuth({ realm, uri: e.DIRECTORY_LDAP_URI ?? "ldaps://127.0.0.1", caFile: e.DIRECTORY_CA, ldapsearch: e.LDAPSEARCH }) : undefined,
  };
}

const COMPRESSIBLE = new Set([".html", ".js", ".css", ".svg", ".json", ".webmanifest", ".txt"]);
interface CachedAsset {
  mtimeMs: number;
  size: number;
  etag: string;
  mime: string;
  cacheControl: string;
  raw: Buffer;
  br: Buffer | null;
  gz: Buffer | null;
}
const assetCache = new Map<string, CachedAsset>();

function staticFile(root: string, rq: Request): Response {
  let rel: string;
  try { rel = decodeURIComponent(new URL(rq.url).pathname === "/" ? "/index.html" : new URL(rq.url).pathname); }
  catch { return new Response("bad request", { status: 400 }); }
  if (rel.includes("\0")) return new Response("bad request", { status: 400 });
  const full = normalize(join(root, rel));
  if (full !== root && !full.startsWith(root + sep)) return new Response("not found", { status: 404 });
  try {
    const st = statSync(full);
    if (!st.isFile()) throw new Error();
    let entry = assetCache.get(full);
    if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
      const ext = extname(full);
      const raw = readFileSync(full);
      const etag = `"${createHash("sha256").update(raw).digest("hex").slice(0, 24)}"`;
      const canCompress = COMPRESSIBLE.has(ext) && raw.length >= 256;
      const br = canCompress ? brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } }) : null;
      const gz = canCompress ? gzipSync(raw, { level: 6 }) : null;
      entry = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        etag,
        mime: MIME[ext] ?? "application/octet-stream",
        cacheControl: ext === ".woff2" ? "public, max-age=31536000, immutable" : "no-cache",
        raw,
        br: br && br.length < raw.length ? br : null,
        gz: gz && gz.length < raw.length ? gz : null,
      };
      if (assetCache.size >= 128) { const oldest = assetCache.keys().next().value; if (oldest !== undefined) assetCache.delete(oldest); }
      assetCache.set(full, entry);
    }
    const headers: Record<string, string> = {
      "content-type": entry.mime,
      "cache-control": entry.cacheControl,
      etag: entry.etag,
      vary: "accept-encoding",
    };
    if (rq.headers.get("if-none-match") === entry.etag) {
      return new Response(null, { status: 304, headers });
    }
    const ae = rq.headers.get("accept-encoding") ?? "";
    let body: Buffer = entry.raw;
    if (entry.br && /\bbr\b/.test(ae)) { body = entry.br; headers["content-encoding"] = "br"; }
    else if (entry.gz && /\bgzip\b/.test(ae)) { body = entry.gz; headers["content-encoding"] = "gzip"; }
    return new Response(new Uint8Array(body), { headers });
  } catch { return new Response("not found", { status: 404 }); }
}

export function makeServer(cfg: ServerCfg) {
  const db = openDb(cfg.db, cfg.migrations);
  const tenantDbs = cfg.tenantDbs
    ? Object.fromEntries(Object.entries(cfg.tenantDbs).map(([k, p]) => [k, openDb(p, cfg.migrations)]))
    : undefined;
  const master = readFileSync(cfg.masterKeyFile, "utf8").trim();
  const env: WebEnv = {
    DB: db,
    ...(tenantDbs ? { TENANT_DBS: tenantDbs } : {}),
    ...(cfg.evidenceDir ? { EVIDENCE_BUCKET: fsBucket(cfg.evidenceDir) } : {}),
    MASTER_KEY: master,
    OIDC_ISSUERS: "[]",
    PUBLIC_URL: cfg.publicUrl,
    ...cfg.env,
  };
  const root = resolve(cfg.publicDir);
  const base = new URL(cfg.publicUrl);
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const c of req) { size += (c as Buffer).length; if (size > 2 * 1024 * 1024) { res.writeHead(413).end(); return; } chunks.push(c as Buffer); }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      // never trust client-supplied identity headers; set the peer ourselves
      const sock = req.socket.remoteAddress ?? "";
      const loop = sock === "127.0.0.1" || sock === "::1" || sock === "::ffff:127.0.0.1";
      let peer = sock.replace(/^::ffff:/, "");
      if (cfg.trustProxy === "cloudflare" && loop && headers.get("cf-connecting-ip")) peer = headers.get("cf-connecting-ip")!;
      else if (cfg.trustProxy === "xff" && loop && headers.get("x-forwarded-for")) peer = headers.get("x-forwarded-for")!.split(",").pop()!.trim();
      headers.delete("cf-connecting-ip"); headers.delete("cf-access-jwt-assertion"); headers.set("cf-connecting-ip", peer);
      const url = new URL(req.url ?? "/", base);
      const r = await handleWeb(new Request(url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method ?? "GET") || !chunks.length ? undefined : Buffer.concat(chunks) }),
        env, { assets: async (rq) => staticFile(root, rq), dirAuth: cfg.dirAuth, ...(cfg.http ? { http: cfg.http } : {}) });
      const out = Object.fromEntries([...r.headers].filter(([k]) => k !== "set-cookie"));
      const cookies = r.headers.getSetCookie();
      res.writeHead(r.status, { ...out, ...(cookies.length ? { "set-cookie": cookies } : {}) });
      res.end(req.method === "HEAD" ? undefined : Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      console.error("server error", e instanceof Error ? e.message : "error");
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  };
  const server = cfg.tlsCert && cfg.tlsKey ? createHttps({ cert: readFileSync(cfg.tlsCert), key: readFileSync(cfg.tlsKey) }, handler) : createHttp(handler);
  // the Cloudflare cron's job: re-sign policies that are about to expire and prune expired evidence archives
  const timer = setInterval(() => {
    const ctx = { env, now: Date.now(), fetchJwks: async () => ({}) };
    renewExpiring(ctx).catch(() => {});
    pruneExpiredArchives(ctx).catch(() => {});
    checkHeldRollouts(ctx).catch(() => {});
    pruneStaleState(ctx).catch(() => {});
  }, 6 * 3_600_000);
  timer.unref();
  return {
    server, env, db,
    close: () => {
      clearInterval(timer);
      server.close();
      db.raw.close();
      if (tenantDbs) for (const tdb of Object.values(tenantDbs)) tdb.raw.close();
    },
  };
}

if (import.meta.main) {
  const cfg = cfgFromEnv(process.env);
  if (!existsSync(cfg.publicDir)) throw new Error(`no console files in ${cfg.publicDir}`);
  if (base(cfg).protocol !== "https:" && !["127.0.0.1", "localhost"].includes(base(cfg).hostname))
    console.warn("PUBLIC_URL is not https: session cookies will not be Secure. Put HTTPS in front before real use.");
  const s = makeServer(cfg);
  s.server.listen(cfg.port, cfg.listen, () => console.log(`obuntu console listening on ${cfg.listen}:${cfg.port} (${cfg.publicUrl})`));
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { s.close(); process.exit(0); });
}
function base(c: ServerCfg) { return new URL(c.publicUrl); }
