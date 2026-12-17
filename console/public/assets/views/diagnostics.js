import { h, field, table, pill, stat, ts, toast, banner, clear, confirmTyped, card, kv, btn, icon, copyBtn, tag, dot } from "../dom.js";
import { api } from "../api.js";
export const title = "Diagnostics";
export const subtitle = "Service health, fleet-wide failing checks, SIEM forwarding and the administrator audit log.";
export async function view(app) {
  const [rep, events, hooks, health] = await Promise.all([
    app.can("compliance.read") ? app.data.compliance() : null,
    app.can("audit.read") ? app.data.audit() : [],
    app.can("webhooks.read") ? app.data.webhooks().catch(() => []) : [],
    api("GET", "/healthz").then(() => "ok", () => "unreachable"),
  ]);
  const failing = new Map();
  for (const d of rep?.devices || []) if (d.status === "active") for (const c of d.failed_checks) failing.set(c, [...(failing.get(c) || []), d]);
  const q = h("input", { type: "search", placeholder: "Filter by actor, action or detail", "aria-label": "Filter the activity log" });
  let kind = "";
  const kinds = [...new Set(events.map((e) => String(e.action).split(".")[0]))].sort();
  const kindSel = h("select", { "aria-label": "Action type" }, [h("option", { value: "" }, "All actions"), ...kinds.map((k) => h("option", { value: k }, k))]);
  kindSel.addEventListener("change", () => { kind = kindSel.value; draw(); });
  const log = h("div", {});
  const draw = () => { const n = q.value.toLowerCase(); clear(log, table([{ head: "When", cell: (e) => ts(e.at), sort: (e) => e.at }, { head: "Actor", cell: (e) => e.actor, sort: (e) => e.actor }, { head: "Action", cell: (e) => tag(e.action), sort: (e) => e.action }, { head: "Detail", cell: (e) => h("span", { class: "sub" }, e.detail || "") }],
    events.filter((e) => (!kind || String(e.action).startsWith(kind + ".") || e.action === kind) && (!n || `${e.actor} ${e.action} ${e.detail}`.toLowerCase().includes(n))), { label: "Activity log", empty: "No activity matches.", limit: 200, dense: true })); };
  q.addEventListener("input", draw); draw();

  const canManageHooks = app.can("webhooks.manage");
  const whName = h("input", { type: "text", maxlength: 80, placeholder: "SOC SIEM", "aria-label": "Webhook name" });
  const whUrl = h("input", { type: "url", placeholder: "endpoint.siem.internal/obuntu", "aria-label": "HTTPS endpoint URL" });
  const whEvents = h("input", { type: "text", value: "*", placeholder: "*, device.*, policy.*", "aria-label": "Events" });
  const secretOut = h("div", {});
  const siemCard = app.can("webhooks.read") ? card("SIEM webhooks", { icon: "send", count: hooks.length, flush: true, sub: "Forward signed audit and compliance events over HTTPS (HMAC-SHA256 in X-Obuntu-Signature-256)." },
    canManageHooks ? h("div", { class: "toolbar inset" }, field("Name", whName), field("HTTPS URL", whUrl), field("Events", whEvents, "comma-separated"), h("span", { class: "spacer" }),
      btn("Add webhook", async () => {
        try {
          const evs = whEvents.value.split(",").map((x) => x.trim()).filter(Boolean);
          const r = await api("POST", "/v1/webhooks", { name: whName.value.trim(), url: whUrl.value.trim(), events: evs.length ? evs : ["*"] });
          app.data.invalidate();
          clear(secretOut, h("div", { class: "pad" }, banner("Copy this HMAC signing secret now; it is shown only once.", "warn"), h("div", { class: "secret" }, h("code", {}, r.secret), copyBtn(r.secret))));
          toast("Webhook added");
        } catch (e) { toast(e.message, true); }
      }, { cls: "primary", icon: "plus" })) : null,
    secretOut,
    table([
      { head: "Name", cell: (w) => w.name || "-" },
      { head: "Destination", cell: (w) => h("code", { class: "tag wrap" }, w.url) },
      { head: "Events", cell: (w) => h("span", { class: "tags" }, w.events.map((x) => h("span", { class: "gtag" }, x))) },
      { head: "Status", cell: (w) => stat(w.enabled ? "Active" : "Paused", w.enabled ? "ok" : "warn") },
      { head: "Last delivery", cell: (w) => w.last_status == null ? "-" : pill(`HTTP ${w.last_status}`, w.last_status >= 200 && w.last_status < 300 ? "ok" : "bad") },
      { head: "", cls: "act", cell: (w) => canManageHooks ? h("div", { class: "row tight" },
        btn("Test", async () => {
          try { const r = await api("POST", `/v1/webhooks/${w.id}/test`, {}); app.data.invalidate(); toast(r.ok ? `Test delivered (HTTP ${r.status})` : `Receiver returned ${r.status}`, !r.ok); app.refresh(); } catch (e) { toast(e.message, true); }
        }, { cls: "sm ghost" }),
        btn(w.enabled ? "Pause" : "Enable", async () => {
          try { await api("PATCH", `/v1/webhooks/${w.id}`, { enabled: !w.enabled }); app.data.invalidate(); toast(w.enabled ? "Paused" : "Enabled"); app.refresh(); } catch (e) { toast(e.message, true); }
        }, { cls: "sm ghost" }),
        btn("Remove", async () => {
          if (!(await confirmTyped({ title: "Remove this webhook?", body: h("p", {}, w.url), word: "", action: "Remove" }))) return;
          try { await api("DELETE", `/v1/webhooks/${w.id}`); app.data.invalidate(); toast("Webhook removed"); app.refresh(); } catch (e) { toast(e.message, true); }
        }, { cls: "sm danger" })) : null }], hooks, { label: "SIEM webhooks", empty: "No SIEM webhooks configured." })) : null;

  return h("div", { class: "stack-y" },
    h("div", { class: "cols" },
      card("Service", { icon: "diagnostics", actions: h("span", { class: "row tight" }, dot(health === "ok" ? "ok" : "bad"), h("span", { class: "mono" }, health === "ok" ? "operational" : "unreachable")) }, kv([
        ["Health", stat(health, health === "ok" ? "ok" : "bad")],
        ["Signed in as", `${app.session.actor.email || app.session.actor.id} (${app.tenant.role})`], ["Sign-in", h("span", { class: "mono" }, app.session.via)],
        ["Session ends", h("span", { class: "mono" }, new Date(app.session.expires_at).toLocaleString())], ["Content policy", h("span", { class: "row tight" }, icon("lock"), "Zero-CDN · Strict CSP")]])),
      rep ? card("Checks failing across the fleet", { icon: "alert", count: failing.size, flush: !!failing.size },
        table([{ head: "Check", cell: ([id]) => tag(id), sort: ([id]) => id }, { head: "Computers", cell: ([, ds]) => ds.length, num: true, sort: ([, ds]) => ds.length },
          { head: "Which", cell: ([, ds]) => h("span", { class: "sub" }, ds.slice(0, 6).map((d) => d.hostname).join(", ") + (ds.length > 6 ? ` and ${ds.length - 6} more` : "")) }], [...failing.entries()], { label: "Failing checks", empty: "No failing checks.", dense: true })) : null),
    siemCard,
    app.can("audit.read") ? card("Activity log", { icon: "terminal", count: events.length, flush: true, sub: "Every change an administrator makes, and every sign-in." },
      h("div", { class: "toolbar inset" }, h("div", { class: "search" }, icon("search"), q), kindSel), log) : null);
}
