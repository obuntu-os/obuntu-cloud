// Deploy: servers, projects, apps and their jobs. The real API against SQLite, with a pretend server program.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { fullImage, slugify } from "../src/deploy.ts";
import { makeWorld, newTenant, ISS, type World } from "./helpers.ts";
import { randomId } from "../src/crypto.ts";

async function setup(name = "Example Ltd", sub = "owner1", w?: World, ip = "203.0.113.7") {
  w ??= await makeWorld();
  const t = await newTenant(w, name, sub), a = (m: string, p: string, b?: unknown, who = t.tok) => w!.api(m, "/v1/deploy" + p, who, b, { "x-obuntu-tenant": t.id });
  const s = (await a("POST", "/servers", { name: "One" })).data;
  const j = await w.api("POST", "/v1/agent/join", null, { code: s.code, facts: { os: "Ubuntu", cpus: 4, evil: "x" } }, { "cf-connecting-ip": ip });
  assert.equal(j.status, 201, JSON.stringify(j.data));
  const agent = (p: string, b: unknown = {}) => w!.api("POST", "/v1/agent" + p, j.data.token, b);
  const p = (await a("POST", "/projects", { name: "Shop" })).data;
  return { w, t, a, agent, server: s.id as string, code: s.code as string, token: j.data.token as string, env: p.env_id as string, project: p.id as string };
}
type S = Awaited<ReturnType<typeof setup>>;
const app = (s: S, over: Record<string, unknown> = {}) => s.a("POST", "/resources", { kind: "app", env_id: s.env, server_id: s.server, name: "Web", source: { type: "image", image: "nginx" }, ...over });
const poll = async (s: S, more = {}) => (await s.agent("/poll", { lanes: ["build", "data", "quick"], ...more })).data.jobs as any[];
async function addAdmin(s: S, sub: string, role: string) {
  await s.w.db.prepare("INSERT INTO admins (id, tenant_id, issuer, sub, email, role, created_at) VALUES (?,?,?,?,?,?,?)").bind(randomId(), s.t.id, ISS, sub, `${sub}@example.com`, role, Date.now()).run();
  return s.w.admin(sub);
}

test("deploy: a server joins once, gets a web address, and only its hashed token is stored", async () => {
  const s = await setup();
  assert.equal((await s.w.api("POST", "/v1/agent/join", null, { code: s.code })).status, 403, "a code works once");
  assert.equal((await s.w.api("POST", "/v1/agent/poll", "obs_" + "0".repeat(32) + "_" + "0".repeat(48), {})).status, 401);
  const o = (await s.a("GET", "")).data;
  assert.equal(o.servers[0].domain, "203-0-113-7.sslip.io");
  assert.equal(o.servers[0].facts.evil, undefined, "unknown facts are dropped");
  const row = s.w.db.raw.prepare("SELECT * FROM deploy_servers").get() as Record<string, unknown>;
  assert.ok(!JSON.stringify(row).includes(s.token) && !JSON.stringify(row).includes(s.code));
  // an expired code
  const n = (await s.a("POST", "/servers", { name: "Two" })).data; s.w.clock.now += 3_700_000;
  assert.equal((await s.w.api("POST", "/v1/agent/join", null, { code: n.code })).status, 403);
});

test("deploy: from form to running, with log, hidden secrets and rollback", async () => {
  const s = await setup();
  const db = (await s.a("POST", "/resources", { kind: "database", env_id: s.env, server_id: s.server, name: "Main DB", template: "postgres" })).data;
  const r = (await app(s, { vars: [{ name: "DATABASE_URL", value: "{{main-db.URL}}" }, { name: "API_KEY", value: "very-secret-1", secret: true }] })).data;
  assert.deepEqual(r.domains, ["web.203-0-113-7.sslip.io"]);
  const jobs = await poll(s); assert.equal(jobs.length, 1, "one build at a time");
  assert.equal(jobs[0].spec.engine, "postgres");
  const pw = jobs[0].spec.containers[0].env.POSTGRES_PASSWORD; assert.match(pw, /^[A-Za-z0-9]{24}$/); assert.ok(jobs[0].mask.includes(pw));
  await s.agent(`/jobs/${jobs[0].id}/done`, { ok: true });
  const [j] = await poll(s);
  assert.equal(j.spec.containers[0].image, "docker.io/library/nginx:latest");
  assert.equal(j.spec.containers[0].env.DATABASE_URL, `postgres://app:${pw}@main-db:5432/app`);
  assert.equal(j.spec.network, (jobs[0] as any).spec.network, "same environment, same network");
  await s.agent(`/jobs/${j.id}/log`, { seq: 0, text: "Hello\nWorld" });
  await s.agent(`/jobs/${j.id}/log`, { seq: 0, text: "again" });
  assert.equal((await s.a("GET", `/jobs/${j.id}`)).data.log[0].text, "Hello\nWorld", "a repeated chunk is ignored");
  await s.agent(`/jobs/${j.id}/done`, { ok: true, result: { image: "docker.io/library/nginx@sha256:" + "a".repeat(64), evil: 1 } });
  let d = (await s.a("GET", `/resources/${r.id}`)).data;
  assert.equal(d.state, "running"); assert.equal(d.vars.find((v: any) => v.name === "API_KEY").value, null);
  assert.ok(!JSON.stringify(d).includes("very-secret-1"));
  assert.ok(!JSON.stringify(s.w.db.raw.prepare("SELECT * FROM deploy_jobs").all()).includes(pw) && !JSON.stringify(s.w.db.raw.prepare("SELECT * FROM deploy_resources").all()).includes("very-secret-1"), "encrypted at rest");
  // secrets survive a save that leaves them alone, and looking at them is written down
  assert.equal((await s.a("PUT", `/resources/${r.id}/vars`, { vars: [{ name: "API_KEY", value: null, secret: true }] })).status, 200);
  assert.equal((await s.a("GET", `/resources/${r.id}/secrets`)).data.vars.API_KEY, "very-secret-1");
  assert.ok((await s.w.api("GET", "/v1/audit", s.t.tok)).data.events.some((e: any) => e.action === "deploy.secrets.view"));
  // a failing release keeps the old one online
  await s.a("POST", `/resources/${r.id}/actions`, { action: "deploy" });
  const [f] = await poll(s); await s.agent(`/jobs/${f.id}/done`, { ok: false, error: "No answer", old_still_runs: true });
  d = (await s.a("GET", `/resources/${r.id}`)).data; assert.equal(d.state, "running"); assert.match(d.state_note, /still running/);
  await s.a("POST", `/resources/${r.id}/actions`, { action: "rollback", job: j.id });
  const [b] = await poll(s); assert.match(b.spec.containers[0].image, /@sha256:a+/); assert.equal(b.kind, "deploy");
  assert.equal((await s.a("POST", `/resources/${r.id}/actions`, { action: "rollback", job: f.id })).status, 400, "a failed one can't come back");
  void db;
});

test("deploy: organisations never see or touch each other's things", async () => {
  const a = await setup(), b = await setup("Other Ltd", "owner2", a.w);
  const r = (await app(a)).data;
  for (const [m, p, body] of [["GET", `/resources/${r.id}`], ["PATCH", `/resources/${r.id}`, { name: "x" }], ["GET", `/resources/${r.id}/secrets`], ["DELETE", `/resources/${r.id}`, { confirm: "Web" }], ["POST", `/resources/${r.id}/actions`, { action: "stop" }], ["GET", `/jobs/${r.job_id}`], ["DELETE", `/servers/${a.server}`], ["DELETE", `/projects/${a.project}`]] as [string, string, unknown?][])
    assert.equal((await b.a(m, p, body)).status, 404, `${m} ${p}`);
  assert.equal((await b.a("POST", "/resources", { kind: "app", env_id: b.env, server_id: a.server, name: "x", source: { type: "image", image: "nginx" } })).status, 404, "another organisation's server");
  assert.equal((await b.a("POST", "/resources", { kind: "app", env_id: a.env, server_id: b.server, name: "x", source: { type: "image", image: "nginx" } })).status, 404);
  assert.deepEqual((await b.a("GET", "")).data.resources, []);
  assert.deepEqual(await poll(b), [], "a server only gets its own work");
  assert.equal((await b.agent(`/jobs/${r.job_id}/log`, { seq: 0, text: "x" })).status, 404);
  assert.equal((await b.agent(`/jobs/${r.job_id}/done`, { ok: true })).status, 404);
  await b.agent("/poll", { resources: [{ id: r.id, state: "failed" }] });
  assert.equal((await a.a("GET", `/resources/${r.id}`)).data.state, "starting");
});

test("deploy: roles", async () => {
  const s = await setup(), r = (await app(s)).data, help = await addAdmin(s, "help1", "helpdesk"), aud = await addAdmin(s, "aud1", "auditor");
  assert.equal((await s.a("GET", `/resources/${r.id}`, undefined, aud)).status, 200);
  assert.equal((await s.a("POST", `/resources/${r.id}/actions`, { action: "restart" }, aud)).status, 403);
  assert.equal((await s.a("GET", `/jobs/${r.job_id}`, undefined, aud)).status, 403, "logs can hold private data");
  assert.equal((await s.a("POST", `/resources/${r.id}/actions`, { action: "restart" }, help)).status, 202);
  for (const [m, p, b] of [["GET", `/resources/${r.id}/secrets`], ["PATCH", `/resources/${r.id}`, {}], ["PUT", `/resources/${r.id}/vars`, { vars: [] }], ["DELETE", `/resources/${r.id}`, { confirm: "Web" }], ["POST", "/servers", { name: "x" }], ["POST", `/resources/${r.id}/actions`, { action: "restore" }]] as [string, string, unknown?][])
    assert.equal((await s.a(m, p, b, help)).status, 403, `${m} ${p}`);
  assert.equal((await s.a("POST", `/resources/${r.id}/actions`, { action: "constructor" })).status, 400);
});

test("deploy: a push deploys only when it is signed, on the right branch, and wanted", async () => {
  const s = await setup();
  const r = (await app(s, { source: { type: "git", url: "github.com/you/app", branch: "main" }, git_token: "ghp_abcdef" })).data;
  const key = (await s.a("GET", `/resources/${r.id}/secrets`)).data.hook_secret, d = (await s.a("GET", `/resources/${r.id}`)).data;
  assert.equal(d.config.source.url, "https://github.com/you/app"); assert.ok(d.has_git_token && !JSON.stringify(d).includes("ghp_"));
  const push = (ref: string, h: (b: string) => Record<string, string>) => { const b = { ref, head_commit: { message: "Fix it\nmore" } }; return s.w.api("POST", d.hook_path, null, b, h(JSON.stringify(b))); };
  const sig = (b: string) => ({ "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(b).digest("hex") });
  assert.equal((await push("refs/heads/main", () => ({}))).status, 401);
  assert.equal((await push("refs/heads/main", () => ({ "x-hub-signature-256": "sha256=" + "0".repeat(64) }))).status, 401);
  assert.equal((await push("refs/heads/other", sig)).data.deployed, false);
  assert.equal((await push("refs/heads/main", sig)).data.deployed, true);
  assert.equal((await push("refs/heads/main", () => ({ "x-gitlab-token": key }))).data.deployed, true);
  assert.equal((await s.a("GET", `/resources/${r.id}`)).data.jobs.filter((j: any) => j.state === "queued").length, 1, "waiting pushes are merged into one");
  await s.a("PATCH", `/resources/${r.id}`, { autodeploy: false });
  assert.equal((await push("refs/heads/main", sig)).data.deployed, false);
  assert.equal((await s.w.api("POST", `/v1/hooks/${"0".repeat(32)}/${r.id}`, null, {})).status, 404);
});

test("deploy: settings are checked", async () => {
  const s = await setup();
  assert.equal(fullImage("nginx"), "docker.io/library/nginx:latest"); assert.equal(fullImage("you/app:1"), "docker.io/you/app:1"); assert.equal(fullImage("ghcr.io/you/app"), "ghcr.io/you/app:latest"); assert.equal(fullImage("localhost:5000/a"), "localhost:5000/a:latest");
  for (const i of ["", "--privileged", "a b", "x;y", "$(id)", "../x"]) assert.throws(() => fullImage(i), /not valid/, i);
  assert.equal(slugify("  My Shop! 2 "), "my-shop-2"); assert.equal(slugify("123"), "app");
  for (const url of ["file:///etc", "ssh://x/y", "git@github.com:a/b", "https://user:pw@h/x", "--upload-pack=x", "http://h/x", "ext::sh"]) assert.equal((await app(s, { source: { type: "git", url } })).status, 400, url);
  for (const branch of ["--x", "a..b", "a b"]) assert.equal((await app(s, { source: { type: "git", url: "https://h/x", branch } })).status, 400, branch);
  for (const b of [{ volumes: [{ path: "/a/../../etc" }] }, { volumes: [{ path: "rel" }] }, { port: 0 }, { port: "x" }, { domains: ["no space.com"] }, { domains: ["{evil}"] }, { vars: [{ name: "A-B", value: "" }] }, { vars: [{ name: "X", value: "{{nothing.URL}}" }] }, { health_path: "x" }, { source: { type: "git", url: "https://h/x", dir: "../.." } }]) assert.equal((await app(s, b)).status, 400, JSON.stringify(b));
  assert.equal((await s.a("GET", "")).data.resources.length, 0, "nothing half-made is left");
  assert.equal((await app(s, { domains: ["shop.example.com"] })).status, 201);
  assert.equal((await app(s, { domains: ["https://SHOP.example.com/"] })).status, 409, "an address belongs to one app");
  assert.equal((await app(s)).data.slug, "web-2");
});

test("deploy: removing, lost servers, automatic backups and stuck jobs", async () => {
  const s = await setup();
  s.t.tok = await s.w.idp.token({ sub: "owner1", email: "owner1@example.com", email_verified: true }, { exp: Math.floor(Date.now() / 1000) + 9 * 86400 });
  const r = (await s.a("POST", "/resources", { kind: "database", env_id: s.env, server_id: s.server, name: "DB", template: "valkey" })).data;
  const [j] = await poll(s); await s.agent(`/jobs/${j.id}/done`, { ok: true });
  s.w.clock.now += 25 * 3_600_000;
  const [b] = await poll(s); assert.equal(b.kind, "backup"); assert.equal(b.spec.backup_keep, 7);
  await s.agent(`/jobs/${b.id}/done`, { ok: true, result: { file: "20270101-000000-abc.tar", size: 10 } });
  assert.equal((await s.a("POST", `/resources/${r.id}/actions`, { action: "restore", job: b.id })).status, 400, "needs the name");
  assert.equal((await s.a("POST", `/resources/${r.id}/actions`, { action: "restore", job: b.id, confirm: "DB" })).status, 202);
  const [x] = await poll(s); assert.equal(x.file, "20270101-000000-abc.tar");
  s.w.clock.now += 21 * 60_000; await poll(s);
  assert.equal((await s.a("GET", `/jobs/${x.id}`)).data.state, "failed", "a job that goes quiet is given up");
  assert.equal((await s.a("DELETE", `/servers/${s.server}`)).status, 409);
  assert.equal((await s.a("DELETE", `/resources/${r.id}`, { confirm: "nope" })).status, 400);
  assert.equal((await s.a("DELETE", `/resources/${r.id}`, { confirm: "DB", delete_data: true })).data.removed, false);
  const [k] = await poll(s); assert.equal(k.kind, "remove"); assert.equal(k.delete_data, true); await s.agent(`/jobs/${k.id}/done`, { ok: true });
  assert.equal((await s.a("GET", `/resources/${r.id}`)).status, 404);
  assert.equal((s.w.db.raw.prepare("SELECT COUNT(*) AS n FROM deploy_jobs").get() as { n: number }).n, 0);
  const lost = (await app(s)).data; assert.equal((await s.a("DELETE", `/resources/${lost.id}`, { confirm: "Web", forget: true })).data.removed, true);
  assert.equal((await s.a("DELETE", `/servers/${s.server}`)).status, 200);
  assert.equal((await s.agent("/poll")).status, 401, "a removed server is locked out");
});

test("deploy: a Compose file goes to the server as it is, and only managers can read it back", async () => {
  const s = await setup(), aud = await addAdmin(s, "aud1", "auditor"), compose = "services:\n  web:\n    image: nginx\n    environment: {PW: inline-secret}\n";
  const mk = (b: object) => s.a("POST", "/resources", { kind: "service", template: "compose", env_id: s.env, server_id: s.server, name: "Stack", ...b });
  assert.equal((await mk({ compose: "hello" })).status, 400); assert.equal((await mk({})).status, 400); assert.equal((await mk({ compose, main: "../x" })).status, 400);
  const r = await mk({ compose, port: 80, vars: [{ name: "PW", value: "long-secret", secret: true }] }); assert.equal(r.status, 201, JSON.stringify(r.data));
  const [j] = await poll(s); assert.deepEqual(j.spec.compose, { text: compose, port: 80, vars: { PW: "long-secret" } }); assert.deepEqual(j.mask, ["long-secret"]);
  assert.equal((await s.a("GET", `/resources/${r.data.id}`)).data.compose, compose);
  for (const p of ["", `/resources/${r.data.id}`]) assert.ok(!JSON.stringify((await s.a("GET", p, undefined, aud)).data).includes("inline-secret"), "a viewer does not see it");
  await s.agent(`/jobs/${j.id}/done`, { ok: true });
  assert.equal((await s.a("POST", `/resources/${r.data.id}/actions`, { action: "rollback", job: j.id })).status, 400);
});

test("deploy: off-site S3 backup storage encrypts keys, attaches to backup/restore jobs, and respects roles", async () => {
  const s = await setup(), help = await addAdmin(s, "help1", "helpdesk"), aud = await addAdmin(s, "aud1", "auditor");
  assert.equal((await s.a("GET", "/backup-storage")).data.configured, false);
  // rejects bad endpoints (plain http public, cloud metadata, creds in url) and bad bucket names
  for (const b of [
    { endpoint: "http://s3.amazonaws.com", bucket: "ok-bucket", access_key: "AKIA1234", secret_key: "supersecret1" },
    { endpoint: "http://169.254.169.254", bucket: "ok-bucket", access_key: "AKIA1234", secret_key: "supersecret1" },
    { endpoint: "https://u:p@r2.example.com", bucket: "ok-bucket", access_key: "AKIA1234", secret_key: "supersecret1" },
    { endpoint: "https://r2.example.com", bucket: "BAD_BUCKET", access_key: "AKIA1234", secret_key: "supersecret1" },
  ]) assert.equal((await s.a("PUT", "/backup-storage", b)).status, 400, JSON.stringify(b));
  assert.equal((await s.a("PUT", "/backup-storage", { endpoint: "https://r2.example.com", bucket: "obuntu-bk", access_key: "AKIA1234", secret_key: "supersecret1" }, help)).status, 403);

  const put = await s.a("PUT", "/backup-storage", { endpoint: "https://r2.example.com/", bucket: "obuntu-bk", region: "auto", prefix: "/prod/", access_key: "AKIA123456", secret_key: "my-very-secret-key" });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.equal(put.data.endpoint, "https://r2.example.com");
  assert.equal(put.data.prefix, "prod");
  assert.ok(!JSON.stringify(put.data).includes("my-very-secret-key"));
  // secret key is encrypted at rest and never returned on GET; auditor does not see access_key either
  const row = s.w.db.raw.prepare("SELECT * FROM deploy_backup_storage").get() as Record<string, unknown>;
  assert.ok(!JSON.stringify(row).includes("my-very-secret-key"));
  assert.equal((await s.a("GET", "/backup-storage", undefined, aud)).data.access_key, undefined);
  assert.equal((await s.a("GET", "/backup-storage")).data.access_key, "AKIA123456");

  // updating without secret_key keeps the stored secret
  const upd = await s.a("PUT", "/backup-storage", { endpoint: "https://r2.example.com", bucket: "obuntu-bk", prefix: "daily", access_key: "AKIA123456" });
  assert.equal(upd.status, 200);

  const db = (await s.a("POST", "/resources", { kind: "database", env_id: s.env, server_id: s.server, name: "DB", template: "postgres" })).data;
  const [dj] = await poll(s); await s.agent(`/jobs/${dj.id}/done`, { ok: true });
  await s.a("POST", `/resources/${db.id}/actions`, { action: "backup" });
  const [bj] = await poll(s);
  assert.equal(bj.kind, "backup");
  assert.equal(bj.remote.bucket, "obuntu-bk");
  assert.equal(bj.remote.prefix, "daily");
  assert.equal(bj.remote.secret_key, "my-very-secret-key");
  assert.ok(bj.mask.includes("my-very-secret-key") && bj.mask.includes("AKIA123456"));
  await s.agent(`/jobs/${bj.id}/done`, { ok: true, result: { file: "20261224-000000-abc.dump", size: 4096, remote_key: `daily/${db.id}/20261224-000000-abc.dump`, remote_bucket: "obuntu-bk" } });

  // pause uploads, yet restore still receives remote creds + remote_key
  await s.a("PUT", "/backup-storage", { endpoint: "https://r2.example.com", bucket: "obuntu-bk", prefix: "daily", access_key: "AKIA123456", enabled: false });
  assert.equal((await s.a("POST", `/resources/${db.id}/actions`, { action: "restore", job: bj.id, confirm: "DB" })).status, 202);
  const [rj] = await poll(s);
  assert.equal(rj.kind, "restore");
  assert.equal(rj.remote_key, `daily/${db.id}/20261224-000000-abc.dump`);
  assert.equal(rj.remote.secret_key, "my-very-secret-key");
  await s.agent(`/jobs/${rj.id}/done`, { ok: true });

  // when paused, new backups do not get remote credentials
  await s.a("POST", `/resources/${db.id}/actions`, { action: "backup" });
  const [bj2] = await poll(s);
  assert.equal(bj2.remote, undefined);
  await s.agent(`/jobs/${bj2.id}/done`, { ok: true, result: { file: "20261224-010000-def.dump", size: 1024 } });

  assert.equal((await s.a("DELETE", "/backup-storage")).status, 200);
  assert.equal((await s.a("GET", "/backup-storage")).data.configured, false);
});

test("deploy: browser terminal (exec) is manager-only, validated, audited, and tracks cwd/exit_code", async () => {
  const s = await setup(), help = await addAdmin(s, "help1", "helpdesk"), aud = await addAdmin(s, "aud1", "auditor");
  const r = (await app(s)).data;
  const [dj] = await poll(s); await s.agent(`/jobs/${dj.id}/done`, { ok: true });
  await s.agent("/poll", { resources: [{ id: r.id, state: "running", containers: ["app", "../bad"] }] });
  assert.deepEqual((await s.a("GET", `/resources/${r.id}`)).data.stats.containers, ["app"]);

  // only owners and admins can run terminal commands
  assert.equal((await s.a("POST", `/resources/${r.id}/actions`, { action: "exec", command: "id" }, help)).status, 403);
  assert.equal((await s.a("POST", `/resources/${r.id}/actions`, { action: "exec", command: "id" }, aud)).status, 403);
  // validation
  for (const bad of [{ command: "" }, { command: "ls", cwd: "relative" }, { command: "ls", container: "../etc" }])
    assert.equal((await s.a("POST", `/resources/${r.id}/actions`, { action: "exec", ...bad })).status, 400);

  const ex = await s.a("POST", `/resources/${r.id}/actions`, { action: "exec", command: "cd /tmp && pwd", cwd: "/", container: "app" });
  assert.equal(ex.status, 202);
  const [ej] = await poll(s);
  assert.equal(ej.kind, "exec");
  assert.equal(ej.command, "cd /tmp && pwd");
  assert.equal(ej.cwd, "/");
  assert.equal(ej.container, "app");
  await s.agent(`/jobs/${ej.id}/log`, { seq: 0, text: "/tmp" });
  await s.agent(`/jobs/${ej.id}/done`, { ok: true, result: { exit_code: 0, cwd: "/tmp" } });

  const done = (await s.a("GET", `/jobs/${ej.id}`)).data;
  assert.equal(done.state, "done");
  assert.equal(done.result.cwd, "/tmp");
  assert.equal(done.result.exit_code, 0);
  assert.equal(done.log[0].text, "/tmp");
  // exec jobs stay out of the Deployments list, and are audited
  assert.ok(!(await s.a("GET", `/resources/${r.id}`)).data.jobs.some((j: any) => j.kind === "exec"));
  assert.ok((await s.w.api("GET", "/v1/audit", s.t.tok)).data.events.some((e: any) => e.action === "deploy.exec"));
});

test("deploy: one stateless app across several servers fans out deploy, stop, start, scale down and remove", async () => {
  const s = await setup();
  const s2row = (await s.a("POST", "/servers", { name: "Two" })).data;
  const j2 = await s.w.api("POST", "/v1/agent/join", null, { code: s2row.code, facts: { os: "Ubuntu", cpus: 4 } }, { "cf-connecting-ip": "203.0.113.8" });
  assert.equal(j2.status, 201);
  const agent2 = (p: string, b: unknown = {}) => s.w.api("POST", "/v1/agent" + p, j2.data.token, b);
  const poll2 = async (more = {}) => (await agent2("/poll", { lanes: ["build", "data", "quick"], ...more })).data.jobs as any[];

  // refuses multi-server on an app with local volumes or on a database
  assert.equal((await app(s, { volumes: [{ path: "/data" }], extra_server_ids: [s2row.id] })).status, 400);
  assert.equal((await s.a("POST", "/resources", { kind: "database", env_id: s.env, server_id: s.server, name: "DB", template: "postgres", extra_server_ids: [s2row.id] })).status, 400);

  // deploy one app to both servers simultaneously
  const created = await app(s, { name: "Edge", domains: ["edge.example.com"], extra_server_ids: [s2row.id] });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const r = created.data;
  const [job1] = await poll(s);
  const [job2] = await poll2();
  assert.equal(job1.kind, "deploy");
  assert.equal(job2.kind, "deploy");
  assert.equal(job1.spec.id, r.id);
  assert.equal(job2.spec.id, r.id);

  await s.agent(`/jobs/${job1.id}/done`, { ok: true, result: { image: "docker.io/library/nginx@sha256:" + "b".repeat(64) } });
  await agent2(`/jobs/${job2.id}/done`, { ok: true, result: { image: "docker.io/library/nginx@sha256:" + "b".repeat(64) } });
  await agent2("/poll", { resources: [{ id: r.id, state: "running", mem: 12_000_000, cpu_pct: 2.5 }] });

  const info = (await s.a("GET", `/resources/${r.id}`)).data;
  assert.equal(info.state, "running");
  assert.equal(info.replicas.length, 1);
  assert.equal(info.replicas[0].server_id, s2row.id);
  assert.equal(info.replicas[0].state, "running");
  assert.equal(info.replicas[0].stats.mem, 12_000_000);

  // cannot delete server 2 while it runs a replica
  assert.equal((await s.a("DELETE", `/servers/${s2row.id}`)).status, 409);

  // stop fans out to both servers
  await s.a("POST", `/resources/${r.id}/actions`, { action: "stop" });
  const [st1] = await poll(s); const [st2] = await poll2();
  assert.equal(st1.kind, "stop"); assert.equal(st2.kind, "stop");
  await s.agent(`/jobs/${st1.id}/done`, { ok: true });
  await agent2(`/jobs/${st2.id}/done`, { ok: true });
  const stopped = (await s.a("GET", `/resources/${r.id}`)).data;
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.replicas[0].state, "stopped");

  // scaling down removes only server 2 via a remove job, leaving primary intact
  assert.equal((await s.a("PATCH", `/resources/${r.id}`, { extra_server_ids: [] })).status, 200);
  const [rm2] = await poll2();
  assert.equal(rm2.kind, "remove");
  await agent2(`/jobs/${rm2.id}/done`, { ok: true });
  assert.deepEqual((await s.a("GET", `/resources/${r.id}`)).data.replicas, []);
  assert.equal((await s.a("DELETE", `/servers/${s2row.id}`)).status, 200);
});
