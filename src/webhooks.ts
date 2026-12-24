// SIEM webhooks and Cloudflare Queues consumer: signs outbound event envelopes with HMAC-SHA256
// (`X-Obuntu-Signature-256: sha256=<hex>`), blocks private / loopback / metadata SSRF targets,
// fans out via `env.EVENTS_QUEUE` with automatic retry on 5xx / transport errors (or direct
// best-effort delivery when Queues are unbound), and runs queued compliance evidence snapshots.
import { fromUtf8, hex, randomBytes, randomId, unwrapKey, utf8, wrapKey } from "./crypto.ts";
import { tenantDbById } from "./tenancy.ts";
import { HttpError, type Ctx, type D1Like, type Env, type MessageBatchLike } from "./types.ts";

export interface SiemEventJob {
  kind: "siem_event";
  tenant_id: string;
  event_id: string;
  at: number;
  actor: string;
  action: string;
  detail: string;
}

export interface SnapshotJob {
  kind: "compliance_snapshot";
  tenant_id: string;
  actor: string;
  params: Record<string, unknown>;
}

export type QueueJob = SiemEventJob | SnapshotJob;

interface WebhookRow {
  id: string;
  tenant_id: string;
  name: string;
  url: string;
  secret_wrapped: string;
  events: string;
  enabled: number;
  created_at: number;
  last_delivery_at: number | null;
  last_status: number | null;
  failure_count: number;
}

const EVENT_PATTERN_RE = /^(\*|[a-z][a-z0-9_]*\.(\*|[a-z0-9_.*-]+))$/;

/** Refuse non-HTTPS, credentials-in-URL, loopback, RFC1918, CGNAT, link-local and cloud metadata targets. */
export function validateWebhookUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 500) throw new HttpError(400, "bad_field", "url must be an https:// URL");
  let u: URL;
  try { u = new URL(raw); } catch { throw new HttpError(400, "bad_field", "url is not valid"); }
  if (u.protocol !== "https:") throw new HttpError(400, "bad_field", "webhook url must use https://");
  if (u.username || u.password) throw new HttpError(400, "bad_field", "webhook url must not embed credentials");
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes("."))
    throw new HttpError(400, "bad_field", "webhook host must be a public hostname");
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) throw new HttpError(400, "bad_field", "webhook url cannot target a private or loopback IP");
  }
  if (host.includes(":")) {
    if (host === "::1" || host === "::" || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || host.startsWith("::ffff:"))
      throw new HttpError(400, "bad_field", "webhook url cannot target a private or loopback IPv6 address");
  }
  return u.toString();
}

export function validateEventFilters(raw: unknown): string[] {
  if (raw === undefined) return ["*"];
  if (!Array.isArray(raw) || !raw.length || raw.length > 24)
    throw new HttpError(400, "bad_field", "events must be a non-empty list of patterns (e.g. *, device.*, policy.*)");
  const out: string[] = [];
  for (const x of raw) {
    if (typeof x !== "string" || !EVENT_PATTERN_RE.test(x))
      throw new HttpError(400, "bad_field", `invalid event pattern ${JSON.stringify(x)}`);
    out.push(x);
  }
  return [...new Set(out)];
}

export function matchesWebhookEvent(patterns: string[], action: string): boolean {
  for (const p of patterns) {
    if (p === "*" || p === action) return true;
    if (p.endsWith(".*") && action.startsWith(p.slice(0, -1))) return true;
  }
  return false;
}

export async function signWebhookPayload(secret: string, tsSeconds: number, bodyText: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(`${tsSeconds}.${bodyText}`)));
  return `sha256=${hex(sig)}`;
}

function parseEvents(s: string): string[] {
  try { const v = JSON.parse(s); return Array.isArray(v) ? v : ["*"]; } catch { return ["*"]; }
}

const isoTs = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Chat services that want a plain sentence instead of a signed event. Their address is itself the secret. */
export function chatKind(url: string): "discord" | "slack" | "ntfy" | null {
  let u: URL; try { u = new URL(url); } catch { return null; }
  if (/^(ptb\.|canary\.)?discord(app)?\.com$/.test(u.hostname) && u.pathname.startsWith("/api/webhooks/")) return "discord";
  if (u.hostname === "hooks.slack.com") return "slack";
  if (u.hostname === "ntfy.sh" || u.hostname.startsWith("ntfy.")) return "ntfy";
  return null;
}
const SAY: Record<string, string> = { "deploy.failed": "❌ {x}: the new version did not work", "deploy.backup.failed": "❌ {x}: the backup did not work", "deploy.deploy": "🚀 {x}: deploying a new version", "deploy.remove": "{x} was removed", "deploy.stop": "{x} was stopped", "deploy.start": "{x} was started", "deploy.restart": "{x} was restarted", "deploy.server.join": "🖥 {x} is connected", "webhook.ping": "✅ Messages from Obuntu Cloud arrive here" };
export function sentence(action: string, detail: string, actor: string): string {
  const t = SAY[action];
  return t ? t.replace("{x}", () => detail) : `${action}: ${detail} (${actor})`;
}

function webhookView(r: WebhookRow) {
  return {
    id: r.id,
    name: r.name,
    url: chatKind(r.url) ? `${new URL(r.url).origin}/…` : r.url,
    chat: chatKind(r.url),
    events: parseEvents(r.events),
    enabled: !!r.enabled,
    created_at: isoTs(Number(r.created_at)),
    last_delivery_at: r.last_delivery_at ? isoTs(Number(r.last_delivery_at)) : null,
    last_status: r.last_status ?? null,
    failure_count: Number(r.failure_count ?? 0),
  };
}

export async function createWebhook(ctx: Ctx, tenantId: string, b: Record<string, unknown>) {
  const url = validateWebhookUrl(b.url);
  const events = validateEventFilters(b.events);
  const name = typeof b.name === "string" ? b.name.trim().slice(0, 80) : "";
  if (/[\u0000-\u001f<>]/.test(name)) throw new HttpError(400, "bad_field", "name is not valid");
  const { db } = await tenantDbById(ctx, tenantId);
  const count = await db.prepare("SELECT COUNT(*) AS n FROM webhooks WHERE tenant_id=?").bind(tenantId).first<{ n: number }>();
  if ((count?.n ?? 0) >= 20) throw new HttpError(409, "limit_reached", "at most 20 webhooks per organisation");
  const id = randomId();
  const secret = typeof b.secret === "string" && b.secret.length >= 16 && b.secret.length <= 128
    ? b.secret
    : `whsec_${hex(randomBytes(24))}`;
  const wrapped = await wrapKey(ctx.env.MASTER_KEY, utf8(secret), `webhook:${tenantId}:${id}`);
  await db.prepare(
    "INSERT INTO webhooks (id, tenant_id, name, url, secret_wrapped, events, enabled, created_at) VALUES (?,?,?,?,?,?,1,?)",
  ).bind(id, tenantId, name, url, wrapped, JSON.stringify(events), ctx.now).run();
  return { id, name, url, events, enabled: true, secret, note: "signing secret is shown once" };
}

export async function listWebhooks(ctx: Ctx, tenantId: string) {
  const { db } = await tenantDbById(ctx, tenantId);
  const { results } = await db.prepare("SELECT * FROM webhooks WHERE tenant_id=? ORDER BY created_at DESC").bind(tenantId).all<WebhookRow>();
  return { webhooks: results.map(webhookView) };
}

export async function patchWebhook(ctx: Ctx, tenantId: string, id: string, b: Record<string, unknown>) {
  const { db } = await tenantDbById(ctx, tenantId);
  const cur = await db.prepare("SELECT * FROM webhooks WHERE id=? AND tenant_id=?").bind(id, tenantId).first<WebhookRow>();
  if (!cur) throw new HttpError(404, "no_webhook");
  const url = b.url !== undefined ? validateWebhookUrl(b.url) : cur.url;
  const events = b.events !== undefined ? JSON.stringify(validateEventFilters(b.events)) : cur.events;
  const enabled = b.enabled !== undefined ? (b.enabled ? 1 : 0) : cur.enabled;
  const name = b.name !== undefined ? String(b.name).trim().slice(0, 80) : cur.name;
  await db.prepare("UPDATE webhooks SET name=?, url=?, events=?, enabled=? WHERE id=? AND tenant_id=?")
    .bind(name, url, events, enabled, id, tenantId).run();
  return { ok: true };
}

export async function deleteWebhook(ctx: Ctx, tenantId: string, id: string) {
  const { db } = await tenantDbById(ctx, tenantId);
  const r = await db.prepare("DELETE FROM webhooks WHERE id=? AND tenant_id=?").bind(id, tenantId).run();
  if (!r.meta.changes) throw new HttpError(404, "no_webhook");
  return { ok: true };
}

async function deliverOne(ctx: Ctx, db: D1Like, hook: WebhookRow, job: SiemEventJob): Promise<number> {
  const secret = fromUtf8(await unwrapKey(ctx.env.MASTER_KEY, hook.secret_wrapped, `webhook:${hook.tenant_id}:${hook.id}`));
  const tsSeconds = Math.floor(job.at / 1000);
  const bodyText = JSON.stringify({
    schema: 1,
    event_id: job.event_id,
    tenant_id: job.tenant_id,
    timestamp: isoTs(job.at),
    actor: job.actor,
    action: job.action,
    detail: job.detail,
  });
  const sig = await signWebhookPayload(secret, tsSeconds, bodyText);
  const sender = ctx.sendWebhook ?? ((u: string, i: RequestInit) => fetch(u, i));
  let status = 0;
  const chat = chatKind(hook.url);
  try {
    const line = sentence(job.action, job.detail, job.actor), link = ctx.env.PUBLIC_URL ?? "";
    const res = chat ? await sender(hook.url, chat === "ntfy"
      ? { method: "POST", headers: { "content-type": "text/plain; charset=utf-8", title: "Obuntu Cloud", ...(link ? { click: link } : {}) }, body: line }
      : { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(chat === "discord" ? { content: `${line}${link ? `\n<${link}>` : ""}`.slice(0, 1900), allowed_mentions: { parse: [] } } : { text: `${line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}${link ? `\n${link}` : ""}` }) })
    : await sender(hook.url, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "user-agent": "Obuntu-Cloud-SIEM/1.0",
        "x-obuntu-event": job.action,
        "x-obuntu-delivery": job.event_id,
        "x-obuntu-timestamp": String(tsSeconds),
        "x-obuntu-signature-256": sig,
      },
      body: bodyText,
    });
    status = res.status;
  } catch {
    status = 0;
  }
  const ok = status >= 200 && status < 300;
  await db.prepare(
    "UPDATE webhooks SET last_delivery_at=?, last_status=?, failure_count = CASE WHEN ? THEN 0 ELSE failure_count + 1 END WHERE id=? AND tenant_id=?",
  ).bind(ctx.now, status, ok ? 1 : 0, hook.id, hook.tenant_id).run();
  return status;
}

/** Deliver a SIEM event to all matching enabled webhooks for the tenant; returns true if any need retry. */
export async function deliverSiemJob(ctx: Ctx, job: SiemEventJob, dbOver?: D1Like): Promise<{ delivered: number; retryNeeded: boolean }> {
  const db = dbOver ?? (await tenantDbById(ctx, job.tenant_id)).db;
  const { results: hooks } = await db.prepare("SELECT * FROM webhooks WHERE tenant_id=? AND enabled=1").bind(job.tenant_id).all<WebhookRow>();
  let delivered = 0, retryNeeded = false;
  for (const h of hooks) {
    if (!matchesWebhookEvent(parseEvents(h.events), job.action)) continue;
    const status = await deliverOne(ctx, db, h, job);
    if (status >= 200 && status < 300) delivered++;
    else if (status === 0 || status === 429 || status >= 500) retryNeeded = true;
  }
  return { delivered, retryNeeded };
}

export async function testWebhook(ctx: Ctx, tenantId: string, id: string, actor: string) {
  const { db } = await tenantDbById(ctx, tenantId);
  const hook = await db.prepare("SELECT * FROM webhooks WHERE id=? AND tenant_id=?").bind(id, tenantId).first<WebhookRow>();
  if (!hook) throw new HttpError(404, "no_webhook");
  const status = await deliverOne(ctx, db, hook, {
    kind: "siem_event",
    tenant_id: tenantId,
    event_id: randomId(),
    at: ctx.now,
    actor,
    action: "webhook.ping",
    detail: hook.name || hook.id,
  });
  return { ok: status >= 200 && status < 300, status };
}

/** Called from `audit()`: enqueues to Cloudflare Queues if bound, otherwise delivers best-effort. */
export async function emitSiemEvent(ctx: Ctx, job: Omit<SiemEventJob, "kind">, db: D1Like): Promise<void> {
  try {
    const anyHook = await db.prepare("SELECT 1 AS ok FROM webhooks WHERE tenant_id=? AND enabled=1 LIMIT 1")
      .bind(job.tenant_id).first<{ ok: number }>();
    if (!anyHook) return;
    const msg: SiemEventJob = { kind: "siem_event", ...job };
    if (ctx.env.EVENTS_QUEUE) {
      await ctx.env.EVENTS_QUEUE.send(msg);
      return;
    }
    await deliverSiemJob(ctx, msg, db);
  } catch {
    // SIEM delivery errors must never break device check-ins or admin actions.
  }
}

/** Cloudflare Queues consumer: processes `siem_event` and `compliance_snapshot` messages. */
export async function processQueueBatch(
  batch: MessageBatchLike<QueueJob>,
  env: Env,
  over: Partial<Ctx> = {},
  runSnapshot?: (ctx: Ctx, tenantId: string, actor: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<void> {
  const ctx: Ctx = { env, now: Date.now(), fetchJwks: async () => ({}), ...over };
  for (const msg of batch.messages) {
    try {
      const job = msg.body;
      if (job.kind === "siem_event") {
        const { retryNeeded } = await deliverSiemJob(ctx, job);
        if (retryNeeded) msg.retry({ delaySeconds: 30 });
        else msg.ack();
      } else if (job.kind === "compliance_snapshot" && runSnapshot) {
        await runSnapshot(ctx, job.tenant_id, job.actor, job.params);
        msg.ack();
      } else {
        msg.ack();
      }
    } catch {
      msg.retry({ delaySeconds: 30 });
    }
  }
}
