// Cloudflare Worker entry with the web console: API (src/index.ts) + browser sign-in/sessions (src/web.ts).
// Static files (console/public) are served by Workers Static Assets (wrangler.toml [assets]).
import { handleWeb, fetchJsonCached, type WebEnv } from "./web.ts";
import { renewExpiring } from "./policy.ts";
import { checkHeldRollouts } from "./rollout.ts";
import { createArchive, pruneExpiredArchives } from "./archive.ts";
import { pruneStaleState } from "./maintenance.ts";
import { processQueueBatch, type QueueJob } from "./webhooks.ts";
import type { MessageBatchLike } from "./types.ts";
export { TenantGuard } from "./guard.ts";

export default {
  fetch: (req: Request, env: WebEnv) => handleWeb(req, env),
  scheduled: async (_e: unknown, env: WebEnv) => {
    const ctx = { env, now: Date.now(), fetchJwks: (u: string) => fetchJsonCached(u, (a, i) => fetch(a, i)) };
    await renewExpiring(ctx);
    await pruneExpiredArchives(ctx);
    await checkHeldRollouts(ctx);
    await pruneStaleState(ctx);
  },
  queue: async (batch: MessageBatchLike<QueueJob>, env: WebEnv) => {
    const fetchJwks = (u: string) => fetchJsonCached(u, (a, i) => fetch(a, i));
    await processQueueBatch(batch, env, { fetchJwks }, (c, tid, actor, params) => createArchive(c, tid, actor, params));
  },
};
