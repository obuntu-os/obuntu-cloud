// Shared pieces of the Deploy pages: states, log window, small forms, live refresh.
import { h, clear, icon, toast, btn, field, ts, copyBtn } from "../dom.js";
import { api } from "../api.js";

export const get = (p) => api("GET", "/v1/deploy" + p);
export const post = (p, b = {}) => api("POST", "/v1/deploy" + p, b);
export const STATE = {
  running: ["ok", "Running"], starting: ["busy", "Deploying"], stopped: ["", "Stopped"], failed: ["bad", "Not working"], new: ["", "Not deployed yet"], removing: ["busy", "Being removed"],
};
export const state = (s) => { const [k, t] = STATE[s] || ["", s]; return h("span", { class: "state " + k }, t); };
export const KIND = { app: "App", database: "Database", service: "Ready-made app" };
export const JOB = { deploy: "Deployment", restart: "Restart", start: "Start", stop: "Stop", backup: "Backup", restore: "Restore", remove: "Removal", exec: "Terminal" };
const JOBSTATE = { queued: ["busy", "Waiting"], running: ["busy", "Busy"], done: ["ok", "Done"], failed: ["bad", "Failed"], cancelled: ["", "Stopped"] };
export const jobState = (s) => { const [k, t] = JOBSTATE[s] || ["", s]; return h("span", { class: "state " + k }, t); };
export const active = (j) => j && (j.state === "queued" || j.state === "running");
export const took = (j) => {
  if (!j.started_at) return "";
  const s = Math.max(0, Math.round((new Date(j.finished_at || Date.now()) - new Date(j.started_at)) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};
export const bytes = (n) => { if (!n) return "0 MB"; const g = n / 1073741824; return g >= 1 ? `${g.toFixed(g < 10 ? 1 : 0)} GB` : `${Math.max(1, Math.round(n / 1048576))} MB`; };
export const glyph = (label, kind) => h("span", { class: "glyph " + (kind || ""), "aria-hidden": "true" }, label.trim().slice(0, 1).toUpperCase());

/** Run something behind a button: the button waits, a problem becomes a message. */
export function act(label, fn, o = {}) {
  const b = btn(label, async () => {
    b.disabled = true;
    try { await fn(b); } catch (e) { toast(e.message, true); } finally { b.disabled = false; }
  }, o);
  return b;
}
/** A small form in a dialog. `fields` is a list of elements; `onok` may throw to keep it open. */
export function ask({ title, text, fields = [], ok = "Save", danger, onok }) {
  const err = h("p", { class: "form-err", role: "alert" });
  const go = h("button", { type: "submit", class: "primary" + (danger ? " danger solid" : "") }, ok);
  const dlg = h("dialog", { class: "modal", "aria-label": title });
  const close = () => { dlg.close?.(); dlg.remove?.(); };
  const form = h("form", { class: "ask", onsubmit: async (e) => {
    e.preventDefault(); clear(err); go.disabled = true;
    try { await onok(close); close(); } catch (x) { clear(err, x.message); } finally { go.disabled = false; }
  } }, h("h2", {}, title), text ? h("p", { class: "muted" }, text) : null, fields, err,
  h("div", { class: "row end" }, h("button", { type: "button", onclick: close }, "Cancel"), go));
  dlg.addEventListener("cancel", close);
  dlg.appendChild(form);
  document.body.appendChild(dlg);
  (dlg.showModal ? dlg.showModal() : dlg.setAttribute("open", ""));
  form.querySelectorAll?.("input,select")?.[0]?.focus?.();
}
export const input = (o) => h("input", { type: "text", autocomplete: "off", spellcheck: "false", ...o });
export const select = (o, options, value) => h("select", o, options.map(([v, t]) => h("option", { value: v, selected: v === value }, t)));

/** A log window that keeps up with a job until it is finished. Stops by itself when the page changes. */
export function logWindow(app, jobId, o = {}) {
  const body = h("pre", { class: "log-b", tabindex: "0", "aria-label": "Log" });
  const status = h("span", { class: "log-s", role: "status" });
  const find = input({ type: "search", placeholder: "Find in log", "aria-label": "Find in log" });
  let text = "", seq = -1, follow = true;
  const draw = () => {
    const q = find.value.trim().toLowerCase(), all = text.split("\n");
    const lines = q ? all.filter((l) => l.toLowerCase().includes(q)) : all;
    clear(body, lines.slice(-3000).map((l) => h("span", { class: "ln" + (/^✗|\b(error|fatal|failed)\b/i.test(l) ? " bad" : "") }, l + "\n")));
    if (follow) body.scrollTop = body.scrollHeight;
  };
  body.addEventListener("scroll", () => { follow = body.scrollHeight - body.scrollTop - body.clientHeight < 40; });
  find.addEventListener("input", draw);
  const wrap = h("div", { class: "log" }, h("div", { class: "log-h" }, status, h("span", { class: "spacer" }), find,
    btn("Copy", async () => { try { await navigator.clipboard.writeText(text); toast("Copied"); } catch { toast("Copy failed: select the text and copy it", true); } }, { cls: "sm ghost", icon: "copy" })), body);
  const tick = async () => {
    const j = await get(`/jobs/${jobId}?after=${seq}`);
    if (j.log.length) { seq = j.log.at(-1).seq; text += (text ? "\n" : "") + j.log.map((l) => l.text).join("\n"); draw(); }
    clear(status, o.plain ? (active(j) ? "Fetching…" : `${text ? text.split("\n").length : 0} lines`) : [jobState(j.state), " ", took(j)]);
    if (!text && !active(j)) clear(body, h("span", { class: "ln muted" }, j.error || (o.plain ? "It has not written anything yet." : "Nothing was logged.")));
    if (!active(j) && j.log.length < 500) { o.ondone?.(j); return false; }
    if (!text && j.state === "queued") clear(body, h("span", { class: "ln muted" }, "Waiting for the server to pick this up…"));
    return true;
  };
  app.live(tick, 1200);
  return wrap;
}

export function jobRows(jobs, open) {
  return h("ul", { class: "rows" }, jobs.map((j) => h("li", {}, h("button", { type: "button", class: "rowlink", onclick: () => open(j) },
    jobState(j.state),
    h("span", { class: "row-main" }, h("b", {}, j.result.commit_message || j.cause || JOB[j.kind] || j.kind), h("span", { class: "sub" }, [JOB[j.kind], j.result.commit ? j.result.commit.slice(0, 7) : null, j.actor === "git" ? "after a push" : j.actor === "schedule" ? "automatic" : j.actor].filter(Boolean).join(" · "))),
    h("span", { class: "row-end sub" }, ts(j.created_at), h("span", {}, took(j))), icon("chevron")))));
}
export { field, copyBtn };
