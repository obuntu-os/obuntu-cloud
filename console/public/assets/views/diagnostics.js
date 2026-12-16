import { h, field, table, pill, when, toast, banner, clear, confirmTyped } from "../dom.js";
import { api } from "../api.js";
export const title = "Diagnostics";
export async function view(app) {
  const rep = app.can("compliance.read") ? await app.data.compliance() : null;
  const failing = new Map();
  for (const d of rep?.devices || []) if (d.status === "active") for (const c of d.failed_checks) failing.set(c, [...(failing.get(c) || []), d]);
  const events = app.can("audit.read") ? await app.data.audit() : [];
  const hooks = app.can("webhooks.read") ? await app.data.webhooks().catch(() => []) : [];
  const q = h("input", { type: "search", placeholder: "Filter the activity log", "aria-label": "Filter the activity log" });
  const log = h("div", {});
  const draw = () => { const n = q.value.toLowerCase(); clear(log, table([{ head: "When", cell: (e) => when(e.at), sort: (e) => e.at }, { head: "Who", cell: (e) => e.actor }, { head: "Action", cell: (e) => h("code", {}, e.action) }, { head: "Detail", cell: (e) => e.detail }],
    events.filter((e) => !n || `${e.actor} ${e.action} ${e.detail}`.toLowerCase().includes(n)), { label: "Activity log", empty: "No activity matches.", limit: 200 })); };
  q.addEventListener("input", draw); draw();
  let health = "checking";
  try { await api("GET", "/healthz"); health = "ok"; } catch { health = "unreachable"; }

  const canManageHooks = app.can("webhooks.manage");
  const whName = h("input", { type: "text", maxlength: 80, placeholder: "SOC SIEM", "aria-label": "Webhook name" });
  const whUrl = h("input", { type: "url", placeholder: "endpoint.siem.internal/obuntu", "aria-label": "HTTPS endpoint URL" });
  const whEvents = h("input", { type: "text", value: "*", placeholder: "*, device.*, policy.*", "aria-label": "Events" });
  const secretOut = h("div", {});
  const siemCard = app.can("webhooks.read") ? h("div", { class: "card" }, h("h2", {}, "SIEM webhooks"),
    h("p", { class: "muted" }, "Forward signed audit and compliance events over HTTPS (HMAC-SHA256 in X-Obuntu-Signature-256)."),
    canManageHooks ? h("div", { class: "row" }, field("Name", whName), field("HTTPS URL", whUrl), field("Events", whEvents, "comma-separated"),
      h("button", { type: "button", class: "primary", onclick: async () => {
        try {
          const evs = whEvents.value.split(",").map((x) => x.trim()).filter(Boolean);
          const r = await api("POST", "/v1/webhooks", { name: whName.value.trim(), url: whUrl.value.trim(), events: evs.length ? evs : ["*"] });
          app.data.invalidate();
          clear(secretOut, banner("Copy this HMAC signing secret now; it is shown only once.", "warn"), h("p", {}, "Secret: ", h("code", {}, r.secret)));
          toast("Webhook added");
        } catch (e) { toast(e.message, true); }
      } }, "Add webhook")) : null,
    secretOut,
    table([
      { head: "Name", cell: (w) => w.name || "-" },
      { head: "Destination", cell: (w) => h("code", {}, w.url) },
      { head: "Events", cell: (w) => w.events.join(", ") },
      { head: "Status", cell: (w) => pill(w.enabled ? "Active" : "Paused", w.enabled ? "ok" : "warn") },
      { head: "Last delivery", cell: (w) => w.last_status == null ? "-" : pill(`HTTP ${w.last_status}`, w.last_status >= 200 && w.last_status < 300 ? "ok" : "bad") },
      { head: "", cell: (w) => canManageHooks ? h("div", { class: "row" },
        h("button", { type: "button", onclick: async () => {
          try { const r = await api("POST", `/v1/webhooks/${w.id}/test`, {}); app.data.invalidate(); toast(r.ok ? `Test delivered (HTTP ${r.status})` : `Receiver returned ${r.status}`, !r.ok); app.refresh(); } catch (e) { toast(e.message, true); }
        } }, "Test"),
        h("button", { type: "button", onclick: async () => {
          try { await api("PATCH", `/v1/webhooks/${w.id}`, { enabled: !w.enabled }); app.data.invalidate(); toast(w.enabled ? "Paused" : "Enabled"); app.refresh(); } catch (e) { toast(e.message, true); }
        } }, w.enabled ? "Pause" : "Enable"),
        h("button", { type: "button", class: "danger", onclick: async () => {
          if (!(await confirmTyped({ title: "Remove this webhook?", body: h("p", {}, w.url), word: "", action: "Remove" }))) return;
          try { await api("DELETE", `/v1/webhooks/${w.id}`); app.data.invalidate(); toast("Webhook removed"); app.refresh(); } catch (e) { toast(e.message, true); }
        } }, "Remove")) : null }], hooks, { label: "SIEM webhooks", empty: "No SIEM webhooks configured." })) : null;

  return h("div", {}, h("div", { class: "card" }, h("h2", {}, "Service"), h("dl", { class: "kv" }, h("dt", {}, "Health"), h("dd", {}, pill(health, health === "ok" ? "ok" : "bad")),
    h("dt", {}, "Signed in as"), h("dd", {}, `${app.session.actor.email || app.session.actor.id} (${app.tenant.role})`), h("dt", {}, "Sign-in"), h("dd", {}, app.session.via),
    h("dt", {}, "Session ends"), h("dd", {}, new Date(app.session.expires_at).toLocaleString()))),
    rep ? h("div", { class: "card" }, h("h2", {}, "Checks failing across the fleet"),
      table([{ head: "Check", cell: ([id]) => h("code", {}, id), sort: ([id]) => id }, { head: "Computers", cell: ([, ds]) => ds.length, num: true, sort: ([, ds]) => ds.length },
        { head: "Which", cell: ([, ds]) => ds.slice(0, 6).map((d) => d.hostname).join(", ") + (ds.length > 6 ? ` and ${ds.length > 6 ? ds.length - 6 : 0} more` : "") }], [...failing.entries()], { label: "Failing checks", empty: "No failing checks." })) : null,
    siemCard,
    app.can("audit.read") ? h("div", { class: "card" }, h("h2", {}, "Activity log"), h("p", { class: "muted" }, "Every change an administrator makes, and every sign-in."), field("Filter", q), log) : null);
}
