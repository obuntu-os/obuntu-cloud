import { HttpError } from "./types.ts";
import type { Ctx, D1Like } from "./types.ts";
import { randomId } from "./crypto.ts";
import { tenantDbById } from "./tenancy.ts";
import { emitSiemEvent } from "./webhooks.ts";

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
      "x-content-type-options": "nosniff", ...headers },
  });
}

export async function readJson(req: Request, limit = 512 * 1024): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.length > limit) throw new HttpError(413, "too_large");
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "bad_json", "body must be a JSON object");
  }
}

export const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export function str(v: unknown, field: string, re: RegExp, max = 200): string {
  if (typeof v !== "string" || v.length > max || !re.test(v)) throw new HttpError(400, "bad_field", `${field} is not valid`);
  return v;
}
export const NAME_RE = /^[^\u0000-\u001f<>]{1,80}$/;
export const RING_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const GROUP_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

export function groupsOf(v: unknown, field = "groups"): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 32) throw new HttpError(400, "bad_field", `${field} must be a short list`);
  return v.map((g) => str(g, field, GROUP_RE));
}

export async function audit(ctx: Ctx, tenantId: string, actor: string, action: string, detail = "", dbOver?: D1Like) {
  let db = dbOver;
  if (!db) {
    try { db = (await tenantDbById(ctx, tenantId)).db; } catch { db = ctx.env.DB; }
  }
  const actorClean = actor.slice(0, 120), detailClean = detail.slice(0, 300);
  await db.prepare("INSERT INTO audit (tenant_id, at, actor, action, detail) VALUES (?,?,?,?,?)")
    .bind(tenantId, ctx.now, actorClean, action, detailClean).run();
  await emitSiemEvent(ctx, { tenant_id: tenantId, event_id: randomId(), at: ctx.now, actor: actorClean, action, detail: detailClean }, db);
}

export function parseJsonCol<T>(s: unknown, dflt: T): T {
  try { return (JSON.parse(String(s)) as T) ?? dflt; } catch { return dflt; }
}

/** Mirror of enterprise/policy.py targeted(): no targets = everyone; host:<glob>; group:<name>. */
export function targeted(targets: string[], hostname: string, groups: string[]): boolean {
  if (!targets.length || targets.includes("all")) return true;
  const short = hostname.split(".")[0].toLowerCase();
  for (const t of targets) {
    const i = t.indexOf(":");
    const kind = i < 0 ? t : t.slice(0, i), val = i < 0 ? "" : t.slice(i + 1);
    if (kind === "host") {
      const re = new RegExp("^" + val.toLowerCase().replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
      if (re.test(short)) return true;
    }
    if (kind === "group" && groups.includes(val)) return true;
  }
  return false;
}
