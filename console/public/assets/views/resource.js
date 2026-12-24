import { h, clear, icon, toast, field, ts, toggle, copyBtn, banner, kv } from "../dom.js";
import { api } from "../api.js";
import { get, post, act, ask, input, select, state, active, bytes, logWindow, jobRows, JOB, jobState, took, KIND } from "./deploy-ui.js";
import { varEditor } from "./vars.js";
export const title = "App";

export async function view(app, id, tab = "overview", jobId) {
  let r = await get("/resources/" + id);
  const over = await get(""), p = over.projects.find((x) => x.id === r.project_id), env = over.envs.find((x) => x.id === r.env_id);
  const manage = app.can("deploy.manage"), operate = app.can("deploy.operate"), base = `app/${id}`;
  const store = r.kind !== "app" || r.config.volumes?.length;
  const tabs = [["overview", "Overview"], ["deployments", "Deployments"], operate ? ["logs", "Logs"] : null, manage ? ["terminal", "Terminal"] : null, ["variables", "Variables"], store ? ["backups", "Backups"] : null, manage ? ["settings", "Settings"] : null].filter(Boolean);
  const run = async (action, more = {}) => { const j = await post(`/resources/${id}/actions`, { action, ...more }); app.go(`${base}/job/${j.job_id}`); };
  const head = () => app.head({ title: r.name, back: [`projects/${p.id}/${env.id}`, `${p.name} · ${env.name}`], state: state(r.state) });
  head();
  if (operate && r.state !== "removing") app.actions(
    r.urls[0] ? h("a", { class: "btn", href: r.urls[0], target: "_blank", rel: "noopener noreferrer" }, "Open", icon("link")) : null,
    r.deployed_at ? (r.state === "stopped" ? act("Start", () => run("start"), {}) : [act("Restart", () => run("restart"), {}), act("Stop", () => ask({ title: `Stop ${r.name}?`, text: "It goes offline until you start it again. Its data stays.", ok: "Stop", onok: () => run("stop") }), {})]) : null,
    act(r.deployed_at ? "Deploy again" : "Deploy", () => run("deploy"), { cls: "primary" }));
  const nav = h("div", { class: "tabs2", role: "navigation", "aria-label": r.name }, tabs.map(([t, l]) => h("a", { href: `#/${base}/${t}`, "aria-current": t === tab || (tab === "job" && t === "deployments") ? "page" : null }, l)));
  const body = h("div", { class: "stack-y" });
  const live = (fn) => app.live(async () => { try { const n = await get("/resources/" + id), was = r.state; r = n; if (was !== r.state) head(); fn?.(); } catch (e) { if (e.status === 404) { toast(`${r.name} was removed`); app.go(`projects/${p.id}/${env.id}`); return false; } throw e; } return true; }, 2500);
  const T = { overview, deployments, job, logs, terminal, variables, backups, settings };
  await (T[tab] || overview)();
  return h("div", { class: "stack-y wide" }, nav, body);

  function overview() {
    const top = h("div", {}), facts = h("div", {}), last = h("div", {});
    const draw = () => {
      const j = r.jobs[0], run1 = r.jobs.find((x) => active(x) && x.kind !== "backup"), fail = j?.kind === "deploy" && j.state === "failed" ? j : null;
      clear(top, run1 ? h("a", { class: "now", href: `#/${base}/job/${run1.id}` }, h("span", { class: "spin" }), h("span", { class: "row-main" }, h("b", {}, `${JOB[run1.kind]} ${run1.state === "queued" ? "is waiting for the server" : "in progress"}`), h("span", { class: "sub" }, run1.cause)), "Follow it", icon("chevron"))
        : fail ? h("div", { class: "banner bad", role: "alert" }, icon("alert"), h("div", {}, h("b", {}, "The last deployment failed. "), fail.error, " ", r.state === "running" ? "The version before it is still online. " : "", h("a", { href: `#/${base}/job/${fail.id}` }, "See the log")))
          : r.state === "failed" ? banner(r.state_note || "It is not running.", "bad") : !r.server.online ? banner(`${r.server.name} is not reporting, so what you see here may be out of date.`, "bad") : null);
      const c = r.config, src = c.source;
      clear(facts, kv([r.urls.length ? ["Web address", h("div", {}, r.urls.map((u) => h("div", {}, h("a", { href: u, target: "_blank", rel: "noopener noreferrer" }, u.replace(/^https?:\/\//, "")))))] : null,
        ["What it is", src?.type === "git" ? h("span", {}, h("a", { href: src.url, target: "_blank", rel: "noopener noreferrer" }, src.url.replace(/^https:\/\//, "")), `, branch ${src.branch}`) : src?.type === "image" ? src.image : c.template === "compose" ? "A Compose file" : `${KIND[r.kind]}: ${c.template}${c.version ? " " + c.version : ""}`],
        ["Runs on", r.replicas?.length
          ? h("div", {}, [
              h("div", { class: "row" }, h("a", { href: "#/servers/" + r.server_id }, r.server.name), state(r.state)),
              ...r.replicas.map((x) => h("div", { class: "row" }, h("a", { href: "#/servers/" + x.server_id }, x.server_name), state(x.state), x.stats?.mem ? h("span", { class: "sub" }, bytes(x.stats.mem)) : null)),
            ])
          : h("a", { href: "#/servers/" + r.server_id }, r.server.name)], ["Name for other apps", h("code", {}, r.slug)],
        r.state === "running" && r.stats.mem ? ["Uses now", `${bytes(r.stats.mem)} memory, ${Math.round(r.stats.cpu_pct)}% of a processor core`] : null, ["Last deployed", ts(r.deployed_at)]]));
      const js = r.jobs.filter((x) => x.kind !== "backup").slice(0, 4);
      clear(last, h("h2", { class: "sec-h" }, "Recent"), js.length ? jobRows(js, (x) => app.go(`${base}/job/${x.id}`)) : h("p", { class: "muted" }, "Nothing yet."));
    };
    draw(); live(draw);
    body.append(top, facts);
    if (r.kind === "database") body.append(connectBox());
    body.append(last);
  }
  function connectBox() {
    const apps = over.resources.filter((x) => x.env_id === r.env_id && x.kind === "app"), out = h("div", {});
    const v = r.config.template === "valkey" ? "REDIS_URL" : "DATABASE_URL";
    return h("section", {}, h("h2", { class: "sec-h" }, "Connect"),
      h("p", { class: "muted" }, "In an app in this environment, use this as the value of a variable. It always holds the right address and password."),
      h("div", { class: "cmd" }, h("pre", {}, `${v}={{${r.slug}.URL}}`), copyBtn(`{{${r.slug}.URL}}`)),
      manage ? h("div", { class: "row" }, apps.length ? act("Add it to an app", () => { const s = select({}, apps.map((x) => [x.id, x.name])), n = input({ value: v, required: true });
        ask({ title: `Connect an app to ${r.name}`, fields: [field("App", s), field("Variable", n, "The name your app expects.")], ok: "Connect and deploy", onok: async () => {
          const x = await get("/resources/" + s.value);
          await api("PUT", `/v1/deploy/resources/${s.value}/vars`, { vars: [...x.vars.filter((y) => y.name !== n.value), { name: n.value, value: `{{${r.slug}.URL}}` }] });
          const j = await post(`/resources/${s.value}/actions`, { action: "deploy" }); app.go(`app/${s.value}/job/${j.job_id}`); } }); }, { icon: "link" }) : null,
      act("Show address and password", async () => { const s = await get(`/resources/${id}/secrets`); clear(out, h("div", { class: "cmd" }, h("pre", {}, s.url), copyBtn(s.url)), h("p", { class: "hint" }, "Only works from inside this environment. Looking at it is noted in the activity log.")); }, { cls: "ghost" })) : null, out);
  }
  function deployments() {
    const box = h("div", {});
    const draw = () => { const js = r.jobs.filter((x) => x.kind !== "backup"); clear(box, js.length ? jobRows(js, (j) => app.go(`${base}/job/${j.id}`)) : h("p", { class: "muted" }, "Nothing has been deployed yet.")); };
    draw(); live(draw); body.append(box);
    if (r.config.source?.type === "git" && manage) body.append(pushBox());
  }
  function pushBox() {
    const on = h("input", { type: "checkbox", checked: !!r.config.autodeploy }), out = h("div", {});
    on.addEventListener("change", async () => { try { await api("PATCH", "/v1/deploy/resources/" + id, { autodeploy: on.checked }); toast(on.checked ? "New commits are deployed by themselves" : "New commits wait until you deploy"); } catch (e) { on.checked = !on.checked; toast(e.message, true); } });
    const url = app.session.server.origin + r.hook_path;
    return h("section", { class: "form" }, h("h2", { class: "sec-h" }, "After every push"), toggle(on, `Deploy new commits on ${r.config.source.branch}`, "Your Git host has to tell us about a push. Set that up once, in the repository's webhook settings."),
      act("Show webhook settings", async () => { const s = await get(`/resources/${id}/secrets`);
        clear(out, field("Address", h("div", { class: "cmd" }, h("pre", {}, url), copyBtn(url))), field("Secret", h("div", { class: "cmd" }, h("pre", {}, s.hook_secret), copyBtn(s.hook_secret))), h("p", { class: "hint" }, "Content type: application/json. Works with GitHub, GitLab, Gitea and Forgejo. Your Git host must be able to reach this address.")); }, {}), out);
  }
  async function job() {
    const j = r.jobs.find((x) => x.id === jobId);
    if (!j) { body.append(h("p", { class: "muted" }, "This is no longer kept. We keep the last 40.")); return; }
    const top = h("div", { class: "job-top" }), end = h("div", {});
    const draw = (x) => clear(top, h("div", { class: "row-main" }, h("h2", {}, x.result.commit_message || x.cause || JOB[x.kind]), h("p", { class: "sub" }, [JOB[x.kind], x.result.commit?.slice(0, 7), "by " + x.actor].filter(Boolean).join(" · "), " · ", ts(x.created_at))),
      active(x) && operate ? act("Stop this", async () => { await api("DELETE", "/v1/deploy/jobs/" + x.id); toast("Stopping"); }, {}) : null,
      !active(x) && x.kind === "deploy" && x.state === "done" && x.result.image && r.config.template !== "compose" && manage && r.jobs.some((y) => y.kind === "deploy" && y.state === "done" && y.created_at > x.created_at) ? act("Go back to this version", () => ask({ title: "Go back to this version?", text: "It runs again with the variables it had then. Data in databases and storage folders stays as it is now.", ok: "Go back", onok: () => run("rollback", { job: x.id }) }), { cls: "primary" }) : null);
    draw(j);
    const done = (x) => { draw(x);
      clear(end, x.state === "done" && x.kind === "deploy" ? h("div", { class: "banner ok" }, icon("check"), h("div", {}, h("b", {}, `${r.name} is online. `), r.urls[0] ? h("a", { href: r.urls[0], target: "_blank", rel: "noopener noreferrer" }, "Open " + r.urls[0].replace(/^https?:\/\//, "")) : null))
        : x.state === "failed" ? h("div", { class: "banner bad", role: "alert" }, icon("alert"), h("div", {}, h("b", {}, x.error), x.kind === "deploy" ? [" Change it in ", h("a", { href: `#/${base}/settings` }, "Settings"), " or ", h("a", { href: `#/${base}/variables` }, "Variables"), ", then deploy again."] : null)) : null); };
    body.append(top, end);
    if (operate) body.append(logWindow(app, jobId, { ondone: done })); else { done(j); body.append(h("p", { class: "muted" }, "Your role can't read logs.")); }
    live();
  }
  async function logs() {
    const box = h("div", {}), load = async () => { const j = await post(`/resources/${id}/actions`, { action: "logs" }); clear(box, logWindow(app, j.job_id, { plain: true })); };
    body.append(h("div", { class: "row" }, h("p", { class: "muted" }, "What the app itself writes, newest at the bottom."), h("span", { class: "spacer" }), act("Refresh", load, { icon: "refresh" })), box);
    if (r.deployed_at || r.state === "running") await load(); else clear(box, h("p", { class: "muted" }, "There is nothing to read before the first deployment."));
    live();
  }
  function terminal() {
    if (!manage) { body.append(h("p", { class: "muted" }, "Only owners and administrators can open a terminal.")); return; }
    const containers = Array.isArray(r.stats?.containers) && r.stats.containers.length ? r.stats.containers : [];
    const pick = containers.length > 1 ? select({ "aria-label": "Container" }, containers.map((c) => [c, c]), containers[0]) : null;
    let cwd = "/", runningJob = null, hIdx = 0;
    const history = [];
    const out = h("pre", { class: "log-b term-b", tabindex: "0", "aria-label": "Terminal output" });
    const cwdEl = h("span", { class: "log-s" }, `${r.slug}:${cwd}`);
    const promptEl = h("span", { class: "term-p" }, "$");
    const cmdIn = input({ class: "term-in", placeholder: "Run a command inside the container (e.g. ls -la)", "aria-label": "Command" });
    const stopBtn = act("Stop", async () => { if (runningJob) { await api("DELETE", "/v1/deploy/jobs/" + runningJob); toast("Stopping"); } }, { cls: "sm ghost" });
    stopBtn.hidden = true;
    const clearBtn = act("Clear", () => clear(out), { cls: "sm ghost" });
    const note = h("div", {});
    const syncState = () => {
      const up = r.state === "running";
      cmdIn.disabled = !up || !!runningJob;
      clear(note, up ? null : h("p", { class: "muted" }, "Start or deploy this app to use the terminal."));
    };
    const appendLine = (text, cls = "ln") => { out.append(h("span", { class: cls }, text + "\n")); out.scrollTop = out.scrollHeight; };
    const form = h("form", { class: "term-bar", onsubmit: async (e) => {
      e.preventDefault();
      const command = cmdIn.value.trim();
      if (!command || runningJob || r.state !== "running") return;
      history.push(command); hIdx = history.length; cmdIn.value = "";
      appendLine(`${r.slug}:${cwd} $ ${command}`, "ln term-cmd");
      try {
        const res = await post(`/resources/${id}/actions`, { action: "exec", command, cwd, ...(pick ? { container: pick.value } : {}) });
        runningJob = res.job_id; stopBtn.hidden = false; syncState();
        let seq = -1;
        app.live(async () => {
          if (runningJob !== res.job_id) return false;
          const j = await get(`/jobs/${res.job_id}?after=${seq}`);
          if (j.log.length) { seq = j.log.at(-1).seq; for (const l of j.log) appendLine(l.text); }
          if (!active(j) && j.log.length < 500) {
            if (j.result?.cwd) { cwd = j.result.cwd; cwdEl.textContent = `${r.slug}:${cwd}`; }
            if (j.state === "failed" && j.error) appendLine(j.error, "ln bad");
            else if (Number.isInteger(j.result?.exit_code) && j.result.exit_code !== 0) appendLine(`exit ${j.result.exit_code}`, "ln bad");
            runningJob = null; stopBtn.hidden = true; syncState(); cmdIn.focus?.();
            return false;
          }
          return true;
        }, 500);
      } catch (err) { appendLine(err.message, "ln bad"); runningJob = null; stopBtn.hidden = true; syncState(); }
    } }, promptEl, cmdIn, h("button", { type: "submit", class: "sm primary" }, "Run"));
    cmdIn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowUp" && history.length) { e.preventDefault(); hIdx = Math.max(0, hIdx - 1); cmdIn.value = history[hIdx] || ""; }
      else if (e.key === "ArrowDown" && history.length) { e.preventDefault(); hIdx = Math.min(history.length, hIdx + 1); cmdIn.value = history[hIdx] || ""; }
      else if (e.key === "c" && e.ctrlKey && runningJob) { e.preventDefault(); api("DELETE", "/v1/deploy/jobs/" + runningJob).catch(() => {}); }
    });
    syncState(); live(syncState);
    body.append(note, h("div", { class: "log term" },
      h("div", { class: "log-h" }, cwdEl, pick, h("span", { class: "spacer" }), stopBtn, clearBtn),
      out, form),
      h("p", { class: "hint" }, "Commands run inside the container with a 60-second limit. Use Up/Down for earlier commands. Each session is recorded in Activity."));
  }
  function variables() {
    const ed = varEditor(r.vars, { others: over.resources.filter((x) => x.env_id === r.env_id && x.id !== id), disabled: !manage });
    const save = async () => { await api("PUT", `/v1/deploy/resources/${id}/vars`, { vars: ed.value() }); };
    body.append(h("p", { class: "muted" }, "Changes take effect with the next deployment."), ed.el, manage ? h("div", { class: "row line" }, act("Save and deploy", async () => { await save(); await run("deploy"); }, { cls: "primary" }), act("Only save", async () => { await save(); toast("Saved. It takes effect with the next deployment."); app.refresh(); })) : null);
    live();
  }
  async function backups() {
    const box = h("div", {}), draw = () => { const js = r.jobs.filter((x) => x.kind === "backup" || x.kind === "restore");
      clear(box, js.length ? h("ul", { class: "rows" }, js.map((j) => h("li", {}, h("div", { class: "rowlink still" }, jobState(j.state), h("span", { class: "row-main" }, h("b", {}, j.kind === "restore" ? "Put back" : ts(j.created_at)), h("span", { class: "sub" }, [j.kind === "restore" ? null : j.actor === "schedule" ? "Automatic" : "By hand", j.result.size ? bytes(j.result.size) : null, j.result.remote_bucket ? `copied to ${j.result.remote_bucket}` : null, j.error || null].filter(Boolean).join(" · "))),
        j.kind === "backup" && j.state === "done" && manage ? act("Put back", () => { const c = input({ required: true }); ask({ title: "Put this backup back?", text: `Everything in ${r.name} is replaced by how it was then. A copy of how it is now is made first.`, fields: [field(`Type ${r.name} to confirm`, c)], ok: "Put back", danger: true, onok: () => run("restore", { job: j.id, confirm: c.value }) }); }, { cls: "sm" }) : null)))) : h("p", { class: "muted" }, "No backups yet.")); };
    draw(); live(draw);
    const b = r.config.backup, every = select({ disabled: !manage }, [["", "Never"], ["6", "Every 6 hours"], ["24", "Every day"], ["168", "Every week"]], b ? String(b.every_hours) : ""), keep = input({ type: "number", min: 1, max: 90, value: String(b?.keep ?? 7), disabled: !manage });
    const remoteBox = h("section", { class: "form" });
    const drawRemote = async () => {
      const st = await get("/backup-storage");
      const openEdit = () => {
        const ep = input({ value: st.endpoint || "", placeholder: "Your storage address (starts with https://)", required: true });
        const bk = input({ value: st.bucket || "", placeholder: "obuntu-backups", required: true });
        const rg = input({ value: st.region || "auto", placeholder: "auto" });
        const pf = input({ value: st.prefix || "", placeholder: "Optional folder prefix" });
        const ak = input({ value: st.access_key || "", required: true });
        const sk = h("input", { type: "password", autocomplete: "new-password", placeholder: st.has_secret ? "Stored. Type to replace it" : "Secret access key", required: !st.has_secret });
        const en = h("input", { type: "checkbox", checked: st.configured ? !!st.enabled : true });
        ask({ title: "Off-site backup storage (S3)", text: "Works with Cloudflare R2, Backblaze B2, AWS S3, MinIO and Hetzner Object Storage. Applies to every backup in this organisation.",
          fields: [field("Endpoint URL", ep), field("Bucket", bk), field("Region", rg), field("Folder prefix", pf), field("Access key", ak), field("Secret key", sk), toggle(en, "Copy new backups here automatically", "Turn off to pause uploads while keeping the settings for restores.")],
          ok: "Save storage", onok: async () => {
            await api("PUT", "/v1/deploy/backup-storage", { endpoint: ep.value.trim(), bucket: bk.value.trim(), region: rg.value.trim() || "auto", prefix: pf.value.trim(), access_key: ak.value.trim(), ...(sk.value ? { secret_key: sk.value.trim() } : {}), enabled: en.checked });
            toast("Off-site backup storage saved"); await drawRemote();
          } });
      };
      clear(remoteBox, h("h2", { class: "sec-h" }, "Off-site backup copies"),
        st.configured
          ? [h("p", { class: "muted" }, st.enabled ? `Every backup is also copied to bucket ${st.bucket} (${st.endpoint}${st.prefix ? ", folder " + st.prefix : ""}). If the server disk fails, Put back fetches it from there.` : `Configured for bucket ${st.bucket} (${st.endpoint}), currently paused. Existing off-site backups can still be restored.`),
             manage ? h("div", { class: "row" }, act("Change storage", openEdit, {}), act("Remove", () => ask({ title: "Remove off-site storage?", text: "New backups will stay only on the server. Files already in your bucket are not deleted.", ok: "Remove", danger: true, onok: async () => { await api("DELETE", "/v1/deploy/backup-storage"); toast("Off-site storage removed"); await drawRemote(); } }), { cls: "ghost" })) : null]
          : [h("p", { class: "hint" }, `Backups are kept on ${r.server.name} itself. Add S3-compatible storage (Cloudflare R2, Backblaze B2, AWS S3 or MinIO) so every backup is also copied off-site.`),
             manage ? h("div", { class: "row" }, act("Set up off-site storage", openEdit, {})) : null]);
    };
    await drawRemote();
    body.append(operate ? h("div", { class: "row" }, act("Back up now", async () => { await post(`/resources/${id}/actions`, { action: "backup" }); toast("The backup has started"); r = await get("/resources/" + id); draw(); }, { cls: "primary" })) : null, box,
      h("section", { class: "form" }, h("h2", { class: "sec-h" }, "Automatic backups"), h("div", { class: "form-grid" }, field("How often", every), field("Keep the last", keep)), h("p", { class: "hint" }, `${r.kind === "database" && r.config.template !== "valkey" ? "Databases are backed up while running." : "The app pauses for a moment while a backup is made."}`),
        manage ? h("div", { class: "row" }, act("Save", async () => { await api("PATCH", "/v1/deploy/resources/" + id, { backup: every.value ? { every_hours: Number(every.value), keep: Number(keep.value) } : null }); toast("Saved"); })) : null),
      remoteBox);
  }
  function settings() {
    const c = r.config, s = c.source || {}, b = c.build || {}, git = s.type === "git", isApp = r.kind === "app";
    const f = { name: input({ value: r.name, required: true }), domains: h("textarea", { rows: 3, spellcheck: "false" }), url: input({ value: s.url || "" }), branch: input({ value: s.branch || "" }), dir: input({ value: s.dir || "", placeholder: "Whole repository" }), image: input({ value: s.image || "" }), token: h("input", { type: "password", autocomplete: "new-password", placeholder: r.has_git_token ? "Stored. Type to replace it" : "Only for a private repository" }),
      build: select({}, [["auto", "Find out by itself"], ["dockerfile", "Dockerfile in the repository"], ["static", "Website without a server part"]], b.type || "auto"), df: input({ value: b.dockerfile || "", placeholder: "Dockerfile" }), bcmd: input({ value: b.build_command || "" }), start: input({ value: b.start_command || "" }), pub: input({ value: b.publish_dir || "", placeholder: "dist" }),
      port: input({ type: "number", min: 1, max: 65535, value: String(c.port || "") }), health: input({ value: c.health_path || "", placeholder: "/health" }), mem: input({ type: "number", min: 64, value: c.memory_mb ? String(c.memory_mb) : "", placeholder: "No limit" }), vols: h("textarea", { rows: 2, spellcheck: "false", placeholder: "/app/data" }) };
    f.domains.value = c.domains.join("\n"); f.vols.value = (c.volumes || []).map((v) => v.path).join("\n");
    const isC = c.template === "compose", file = h("textarea", { rows: 16, spellcheck: "false" }), part = input({ value: c.main || "", placeholder: "Found by its port" }), cport = input({ type: "number", min: 1, max: 65535, value: c.port ? String(c.port) : "", placeholder: "Found in the file" });
    file.value = r.compose || "";
    const otherServers = isApp ? over.servers.filter((sv) => sv.id !== r.server_id) : [];
    const curExtra = new Set((r.replicas || []).filter((x) => x.state !== "removing").map((x) => x.server_id));
    const extraBoxes = otherServers.map((sv) => ({ id: sv.id, name: sv.name, cb: h("input", { type: "checkbox", checked: curExtra.has(sv.id) }) }));
    const save = async () => {
      const o = isC ? { name: f.name.value.trim(), compose: file.value, main: part.value.trim(), port: cport.value ? Number(cport.value) : null } : { name: f.name.value.trim(), memory_mb: f.mem.value ? Number(f.mem.value) : null };
      if (r.kind !== "database") o.domains = f.domains.value.split(/[\s,]+/).filter(Boolean);
      if (isApp) { o.source = git ? { type: "git", url: f.url.value, branch: f.branch.value, dir: f.dir.value } : { type: "image", image: f.image.value }; o.port = Number(f.port.value); o.health_path = f.health.value.trim();
        if (git) { o.build = { type: f.build.value, dockerfile: f.df.value, build_command: f.bcmd.value, start_command: f.start.value, publish_dir: f.pub.value }; if (f.token.value) o.git_token = f.token.value; }
        o.volumes = f.vols.value.split("\n").map((x) => x.trim()).filter(Boolean).map((path) => (c.volumes || []).find((v) => v.path === path) || { path });
        if (otherServers.length) o.extra_server_ids = extraBoxes.filter((x) => x.cb.checked).map((x) => x.id); }
      await api("PATCH", "/v1/deploy/resources/" + id, o);
    };
    body.append(h("form", { class: "form", onsubmit: (e) => e.preventDefault() },
      field("Name", f.name),
      r.kind !== "database" ? field("Web addresses", f.domains, "One on each line. Point the domain to the server first; HTTPS is then arranged for you.") : null,
      git ? [h("h2", { class: "sec-h" }, "Source"), field("Repository", f.url), h("div", { class: "form-grid" }, field("Branch", f.branch), field("Folder", f.dir), field("Access token", f.token)), h("h2", { class: "sec-h" }, "Build"), h("div", { class: "form-grid" }, field("How to build it", f.build), field("Dockerfile", f.df), field("Build command", f.bcmd), field("Start command", f.start), field("Built website folder", f.pub))] : isApp ? field("Image", f.image) : null,
      isC ? [field("Compose file", file), h("div", { class: "form-grid" }, field("Which part is the website", part), field("Its port", cport))] : null,
      isC ? null : h("h2", { class: "sec-h" }, "Running"), isC ? null : h("div", { class: "form-grid" }, isApp ? [field("Port", f.port), field("Health check", f.health, "A page that only works when the app does. A new version goes online only after it answers.")] : null, field("Memory limit in MB", f.mem)),
      isApp ? field("Folders to keep", f.vols, "Files written here survive a new version. An app with storage goes offline for a few seconds while it is replaced.") : null,
      isApp && otherServers.length ? [h("h2", { class: "sec-h" }, "Also run on other servers"), h("p", { class: "hint" }, "Deploy, restart and stop apply to every selected server. Only for apps without local storage folders."), ...extraBoxes.map((x) => toggle(x.cb, x.name))] : null,
      h("div", { class: "row line" }, act("Save and deploy", async () => { await save(); await run("deploy"); }, { cls: "primary" }), act("Only save", async () => { await save(); toast("Saved. It takes effect with the next deployment."); app.refresh(); }))),
    h("section", { class: "danger-zone" }, h("div", {}, h("h2", {}, `Remove ${r.name}`), h("p", { class: "muted" }, "Takes it offline and removes it from the server.")), act("Remove…", () => {
      const n = input({ required: true }), data = h("input", { type: "checkbox" });
      ask({ title: `Remove ${r.name}?`, text: "It goes offline right away.", danger: true, ok: "Remove", fields: [store ? toggle(data, "Also delete its data and backups", "This can't be undone. Leave it off to keep them on the server.") : null, field(`Type ${r.name} to confirm`, n)],
        onok: async () => { const x = await api("DELETE", "/v1/deploy/resources/" + id, { confirm: n.value, delete_data: data.checked, forget: !r.server.joined }); if (x.removed) app.go(`projects/${p.id}/${env.id}`); else { toast("Removing it"); app.go(`${base}/overview`); } } });
    }, { cls: "danger" })));
    if (!r.server.online) body.append(h("p", { class: "hint" }, "The server is not reporting. If it is gone for good: ", act("remove only the entry here", async () => ask({ title: "Remove only the entry?", text: "Anything still on the server is left alone.", danger: true, ok: "Remove entry", onok: async () => { await api("DELETE", "/v1/deploy/resources/" + id, { confirm: r.name, forget: true }); app.go(`projects/${p.id}/${env.id}`); } }), { cls: "sm ghost" })));
    live();
  }
}
