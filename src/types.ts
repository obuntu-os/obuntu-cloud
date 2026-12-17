// Minimal structural types so the service builds and tests without @cloudflare/workers-types.
// Cloudflare's D1Database satisfies D1Like; the tests use a node:sqlite adapter.
export interface D1Stmt {
  bind(...v: unknown[]): D1Stmt;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number } }>;
}
export interface D1Like {
  prepare(q: string): D1Stmt;
}

// Structural Durable Object types so `TenantGuard` runs on Cloudflare Workers without runtime imports.
export interface GuardStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(keys: string | string[]): Promise<boolean | number>;
  list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>>;
  setAlarm?(scheduledTime: number): Promise<void>;
  getAlarm?(): Promise<number | null>;
}
export interface GuardStateLike {
  storage: GuardStorageLike;
}
export interface GuardStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}
export interface GuardNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown, options?: { locationHint?: string }): GuardStubLike;
  jurisdiction?(j: "eu" | "fedramp"): GuardNamespaceLike;
}

export type Jurisdiction = "global" | "eu" | "uk" | "us" | "fedramp";

// Structural Cloudflare R2 types so Workers R2 and self-hosted / mock buckets share one interface.
export interface R2ObjectBodyLike {
  text(): Promise<string>;
}
export interface R2BucketLike {
  put(key: string, value: string | Uint8Array, options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  delete(keys: string | string[]): Promise<void>;
}

// Structural Cloudflare Queues types for async SIEM webhook delivery and compliance snapshots.
export interface QueueMessageLike<T = unknown> {
  id?: string;
  body: T;
  attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}
export interface MessageBatchLike<T = unknown> {
  queue?: string;
  messages: readonly QueueMessageLike<T>[];
}
export interface QueueLike<T = unknown> {
  send(message: T, options?: { delaySeconds?: number }): Promise<void>;
}

export interface Env {
  DB: D1Like;
  /** Optional map of dedicated per-tenant D1 databases (or `DB_<NAME>` bindings on `Env`). */
  TENANT_DBS?: Record<string, D1Like>;
  /** Optional Durable Object namespace (`TenantGuard`) for per-tenant nonces and rate limits. */
  GUARD?: GuardNamespaceLike;
  /** Optional Cloudflare R2 bucket for immutable signed compliance evidence archives. */
  EVIDENCE_BUCKET?: R2BucketLike;
  /** Optional Cloudflare Queue for async SIEM webhook fan-out and compliance snapshots. */
  EVENTS_QUEUE?: QueueLike;
  /** base64 of 32 random bytes; wraps tenant signing keys at rest (wrangler secret). */
  MASTER_KEY: string;
  /** JSON: [{issuer, audience, jwks_uri?, name?}] */
  OIDC_ISSUERS: string;
  ALLOW_SIGNUP?: string;
  SAAS_MODE?: string;
  PUBLIC_URL?: string;
  PLATFORM_ADMIN_EMAILS?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_USAGE?: string;
  STRIPE_PRICE_TEAM?: string;
  STRIPE_PRICE_ENTERPRISE?: string;
  STRIPE_METER_EVENT_NAME?: string;
}

export type Role = "owner" | "admin" | "helpdesk" | "auditor";
export interface Actor { issuer: string; sub: string; email: string }
export interface Ctx {
  env: Env;
  now: number;                       // ms since epoch (injectable for tests)
  fetchJwks: (uri: string) => Promise<unknown>;
  sendWebhook?: (url: string, init: RequestInit) => Promise<Response>;
}

export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}
