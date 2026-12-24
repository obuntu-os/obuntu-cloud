// Obuntu Cloud: Cloudflare Worker entry. Experimental prototype.
import { HttpError, type Ctx, type Env, type MessageBatchLike } from "./types.ts";
export { TenantGuard } from "./guard.ts";
import { json } from "./util.ts";
import * as admin from "./admin.ts";
import * as device from "./device.ts";
import * as deploy from "./deploy.ts";
import { renewExpiring } from "./policy.ts";
import { checkHeldRollouts } from "./rollout.ts";
import { createArchive, pruneExpiredArchives } from "./archive.ts";
import { pruneStaleState } from "./maintenance.ts";
import { handleScim } from "./scim.ts";
import { handlePaddleWebhook, handleStripeWebhook } from "./billing.ts";
import { getPlatformBillingConfig, getPlatformSupportDiagnostics, listPlatformTenants, patchPlatformTenant, putPlatformBillingConfig } from "./platform.ts";
import { processQueueBatch, type QueueJob } from "./webhooks.ts";

type Handler = (ctx: Ctx, req: Request, ...p: string[]) => Promise<Response>;
const routes: [string, RegExp, Handler][] = [];
const add = (m: string, path: string, h: Handler) =>
  routes.push([m, new RegExp("^" + path.replace(/:[a-z]+/g, "([0-9a-zA-Z_-]+)") + "$"), h]);

add("POST", "/v1/enrol", device.enrol);
add("GET", "/v1/device/policy", device.policyFor);
add("POST", "/v1/device/checkin", device.checkin);
add("POST", "/v1/device/rotate-key", device.rotateKey);
add("POST", "/v1/device/leave", device.leave);

add("POST", "/v1/tenants", admin.createTenant);
add("GET", "/v1/tenant", admin.tenantInfo);
add("PATCH", "/v1/tenant", admin.patchTenant);
add("GET", "/v1/tenant/plan", admin.getPlan);
add("PATCH", "/v1/tenant/plan", admin.patchPlan);
add("POST", "/v1/billing/checkout", admin.createBillingCheckout);
add("POST", "/v1/billing/webhook", handleStripeWebhook);
add("POST", "/v1/billing/paddle-webhook", handlePaddleWebhook);
add("GET", "/v1/tenant/gdpr/export", admin.gdprExport);
add("DELETE", "/v1/tenant/gdpr/erase", admin.gdprErase);
add("POST", "/v1/tenant/backup", admin.pqBackup);
add("POST", "/v1/tenant/support-grant", admin.grantSupport);
add("DELETE", "/v1/tenant/support-grant", admin.revokeSupport);
add("GET", "/v1/platform/tenants", listPlatformTenants);
add("PATCH", "/v1/platform/tenants/:id", patchPlatformTenant);
add("GET", "/v1/platform/tenants/:id/support", getPlatformSupportDiagnostics);
add("GET", "/v1/platform/billing-config", getPlatformBillingConfig);
add("PUT", "/v1/platform/billing-config", putPlatformBillingConfig);
add("PUT", "/v1/tenant/rings", admin.setRings);
add("POST", "/v1/admins", admin.addAdmin);
add("GET", "/v1/admins", admin.listAdmins);
add("PATCH", "/v1/admins/:id", admin.setAdminRole);
add("DELETE", "/v1/admins/:id", admin.removeAdmin);
add("POST", "/v1/invites", admin.createTenantInvite);
add("GET", "/v1/invites", admin.listTenantInvites);
add("DELETE", "/v1/invites/:id", admin.deleteTenantInvite);
add("POST", "/v1/join-codes", admin.createJoinCode);
add("GET", "/v1/groups", admin.listTenantGroups);
add("POST", "/v1/scim/tokens", admin.createTenantScimToken);
add("GET", "/v1/scim/tokens", admin.listTenantScimTokens);
add("DELETE", "/v1/scim/tokens/:id", admin.deleteTenantScimToken);
add("GET", "/v1/devices", admin.listDevices);
add("GET", "/v1/devices/:id", admin.getDevice);
add("PATCH", "/v1/devices/:id", admin.patchDevice);
add("DELETE", "/v1/devices/:id", admin.revokeDevice);
add("POST", "/v1/devices/:id/actions", admin.requestAction);
add("GET", "/v1/devices/:id/actions", (c, r, id) => admin.listActions(c, r, id));
add("DELETE", "/v1/devices/:id/actions/:aid", admin.cancelAction);
add("GET", "/v1/actions", (c, r) => admin.listActions(c, r));
add("POST", "/v1/policy", admin.publishPolicy);
add("GET", "/v1/policy", admin.listPolicies);
add("GET", "/v1/policy/:serial", (c, r, s) => admin.getPolicy(c, r, Number(s)));
add("GET", "/v1/policy/:serial/rollout", (c, r, s) => admin.getPolicyRollout(c, r, Number(s)));
add("POST", "/v1/policy/:serial/rollout", (c, r, s) => admin.postPolicyRollout(c, r, Number(s)));
add("GET", "/v1/compliance", admin.compliance);
add("POST", "/v1/compliance/archives", admin.archiveCompliance);
add("GET", "/v1/compliance/archives", admin.listComplianceArchives);
add("GET", "/v1/compliance/archives/:id", admin.getComplianceArchive);
add("PUT", "/v1/compliance/archives/:id/signature", admin.signComplianceArchive);
add("DELETE", "/v1/compliance/archives/:id", admin.deleteComplianceArchive);
add("POST", "/v1/webhooks", admin.createSiemWebhook);
add("GET", "/v1/webhooks", admin.listSiemWebhooks);
add("PATCH", "/v1/webhooks/:id", admin.patchSiemWebhook);
add("DELETE", "/v1/webhooks/:id", admin.deleteSiemWebhook);
add("POST", "/v1/webhooks/:id/test", admin.testSiemWebhook);
add("GET", "/v1/audit", admin.auditLog);

add("GET", "/v1/deploy", deploy.overview);
add("GET", "/v1/deploy/catalog", deploy.catalog);
add("GET", "/v1/deploy/backup-storage", deploy.getBackupStorage);
add("PUT", "/v1/deploy/backup-storage", deploy.putBackupStorage);
add("DELETE", "/v1/deploy/backup-storage", deploy.deleteBackupStorage);
add("POST", "/v1/deploy/servers", deploy.createServer);
add("POST", "/v1/deploy/servers/:id/code", deploy.serverCode);
add("PATCH", "/v1/deploy/servers/:id", deploy.patchServer);
add("DELETE", "/v1/deploy/servers/:id", deploy.deleteServer);
add("POST", "/v1/deploy/projects", deploy.createProject);
add("PATCH", "/v1/deploy/projects/:id", deploy.patchProject);
add("DELETE", "/v1/deploy/projects/:id", deploy.deleteProject);
add("POST", "/v1/deploy/projects/:id/envs", deploy.createEnv);
add("DELETE", "/v1/deploy/envs/:id", deploy.deleteEnv);
add("POST", "/v1/deploy/resources", deploy.createResource);
add("GET", "/v1/deploy/resources/:id", deploy.getResource);
add("PATCH", "/v1/deploy/resources/:id", deploy.patchResource);
add("DELETE", "/v1/deploy/resources/:id", deploy.deleteResource);
add("PUT", "/v1/deploy/resources/:id/vars", deploy.putVars);
add("GET", "/v1/deploy/resources/:id/secrets", deploy.secrets);
add("POST", "/v1/deploy/resources/:id/actions", deploy.action);
add("GET", "/v1/deploy/jobs/:id", deploy.getJob);
add("DELETE", "/v1/deploy/jobs/:id", deploy.cancelJob);
add("POST", "/v1/hooks/:tid/:rid", deploy.gitHook);
add("POST", "/v1/agent/join", deploy.agentJoin);
add("POST", "/v1/agent/poll", deploy.agentPoll);
add("POST", "/v1/agent/jobs/:id/log", deploy.agentLog);
add("POST", "/v1/agent/jobs/:id/done", deploy.agentDone);

const jwksCache = new Map<string, { at: number; v: unknown }>();
async function fetchJwks(uri: string): Promise<unknown> {
  const hit = jwksCache.get(uri);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.v;
  const r = await fetch(uri, { headers: { accept: "application/json" } });
  if (!r.ok) throw new HttpError(502, "jwks_unavailable");
  const v = await r.json();
  jwksCache.set(uri, { at: Date.now(), v });
  return v;
}

export async function handle(req: Request, env: Env, over: Partial<Ctx> = {}): Promise<Response> {
  const ctx: Ctx = { env, now: Date.now(), fetchJwks, ...over };
  const url = new URL(req.url);
  try {
    if (url.pathname === "/healthz") return json({ ok: true });
    if (url.pathname === "/scim/v2" || url.pathname.startsWith("/scim/v2/")) return await handleScim(ctx, req);
    let pathMatched = false;
    for (const [m, re, h] of routes) {
      const hit = re.exec(url.pathname);
      if (!hit) continue;
      pathMatched = true;
      if (m !== req.method) continue;
      return await h(ctx, req, ...hit.slice(1));
    }
    throw pathMatched ? new HttpError(405, "method_not_allowed") : new HttpError(404, "not_found");
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status, e.status === 429 ? { "retry-after": "60" } : {});
    console.error("unhandled", e instanceof Error ? e.message : "error");     // never log request bodies
    return json({ error: "internal" }, 500);
  }
}

export default {
  fetch: (req: Request, env: Env) => handle(req, env),
  scheduled: async (_e: unknown, env: Env) => {
    const ctx = { env, now: Date.now(), fetchJwks };
    await renewExpiring(ctx);
    await pruneExpiredArchives(ctx);
    await checkHeldRollouts(ctx);
    await pruneStaleState(ctx);
  },
  queue: async (batch: MessageBatchLike<QueueJob>, env: Env) => {
    await processQueueBatch(batch, env, { fetchJwks }, (c, tid, actor, params) => createArchive(c, tid, actor, params));
  },
};
