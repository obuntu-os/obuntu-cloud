import { h, field, table, pill, when, toast, confirmTyped, banner, clear, groupsOf, empty } from "../dom.js";
import { api } from "../api.js";
export const title = "Users & groups";
const ROLES = [["owner", "Owner", "Everything, including who the administrators are"], ["admin", "Administrator", "Devices and policy; not administrators"],
  ["helpdesk", "Help desk", "Look at computers, hand out join codes, lock a screen"], ["auditor", "Auditor", "Read-only, including the audit log"]];
const roleName = (r) => (ROLES.find((x) => x[0] === r || (r === "viewer" && x[0] === "auditor")) || [r, r])[1];

export async function view(app) {
  const manage = app.can("admins.manage");
  const [devs, syncedGroups, admins, tokens] = await Promise.all([
    app.can("devices.read") ? app.data.devices() : [],
    app.can("devices.read") ? app.data.groups().catch(() => null) : null,
    app.can("admins.read") ? app.data.admins().catch(() => []) : [],
    manage ? app.data.scimTokens().catch(() => []) : [],
  ]);
  const groupRows = syncedGroups ?? [...groupsOf(devs.filter((d) => d.status === "active")).entries()].map(([name, ds]) => ({
    name, display_name: name, source: "devices", mapped_role: null, devices: ds.map((d) => d.hostname),
  }));
  const email = h("input", { type: "email", placeholder: "name@example.com", "aria-label": "E-mail" });
  const role = h("select", { "aria-label": "Role" }, ROLES.map(([v, t]) => h("option", { value: v, selected: v === "admin" }, t)));

  const tokLabel = h("input", { type: "text", maxlength: 80, placeholder: "Entra ID / Okta SCIM", "aria-label": "SCIM connector label" });
  const tokDays = h("input", { type: "number", min: 1, max: 730, value: 365, "aria-label": "Token lifetime in days" });
  const tokOut = h("div", {});
  const scimCard = manage ? h("div", { class: "card" }, h("h2", {}, "SCIM 2.0 group & admin sync"),
    h("p", { class: "muted" }, "Synchronise policy groups and console administrator seats automatically from your identity provider or directory."),
    h("p", {}, "SCIM 2.0 base URL: ", h("code", {}, `${app.session.server.origin}/scim/v2`)),
    h("div", { class: "row" }, field("Connector label", tokLabel), field("Valid for (days)", tokDays),
      h("button", { type: "button", class: "primary", onclick: async () => {
        try {
          const r = await api("POST", "/v1/scim/tokens", { label: tokLabel.value.trim(), ttl_days: Number(tokDays.value) });
          app.data.invalidate();
          clear(tokOut, banner("Copy this SCIM bearer token now; it is shown once.", "warn"), h("p", {}, "Token: ", h("code", {}, r.token)));
          toast("SCIM token created");
        } catch (e) { toast(e.message, true); }
      } }, "Create SCIM token")),
    tokOut,
    table([
      { head: "Label", cell: (t) => t.label || "-" },
      { head: "Last used", cell: (t) => t.last_used_at ? when(t.last_used_at) : "Never" },
      { head: "Expires", cell: (t) => h("span", {}, new Date(t.expires_at).toLocaleDateString(), t.expired ? " " : "", t.expired ? pill("Expired", "bad") : null) },
      { head: "", cell: (t) => h("button", { type: "button", class: "danger", onclick: async () => {
        if (!(await confirmTyped({ title: "Revoke this SCIM token?", body: h("p", {}, t.label || t.id), word: "", action: "Revoke" }))) return;
        try { await api("DELETE", `/v1/scim/tokens/${t.id}`); app.data.invalidate(); toast("SCIM token revoked"); app.refresh(); } catch (e) { toast(e.message, true); }
      } }, "Revoke") }], tokens, { label: "SCIM tokens", empty: "No SCIM tokens created yet." })) : null;

  return h("div", {},
    h("div", { class: "card" }, h("h2", {}, "Groups"), h("p", { class: "muted" }, "Groups target policy across computers and can be assigned on computers or synchronised over SCIM 2.0."),
      table([
        { head: "Group", cell: (g) => h("span", {}, h("strong", {}, g.name), g.source !== "devices" ? " " : "", g.source !== "devices" ? pill("SCIM", "info") : null, g.mapped_role ? " " : "", g.mapped_role ? pill(`Console: ${roleName(g.mapped_role)}`, "ok") : null), sort: (g) => g.name },
        { head: "Computers", cell: (g) => g.devices.length, num: true, sort: (g) => g.devices.length },
        { head: "Members", cell: (g) => g.devices.length ? g.devices.slice(0, 8).join(", ") + (g.devices.length > 8 ? ` and ${g.devices.length - 8} more` : "") : "-" },
        { head: "", cell: () => app.can("policy.read") ? h("a", { href: `#/policy/groups` }, "Permissions") : null }], groupRows, { label: "Groups", empty: "No groups yet. Add computers to a group from Devices & inventory or sync groups over SCIM 2.0." })),
    app.can("admins.read") ? h("div", { class: "card" }, h("h2", {}, "Administrators and roles"),
      table([{ head: "Administrator", cell: (a) => h("span", {}, a.email || a.sub || a.id, a.scim_managed ? " " : "", a.scim_managed ? pill("SCIM", "info") : null) },
        { head: "Role", cell: (a) => manage && a.id ? roleSel(app, a) : pill(roleName(a.role)) },
        { head: "", cell: (a) => manage && a.id ? h("button", { type: "button", class: "danger", onclick: async () => {
          if (!(await confirmTyped({ title: "Remove this administrator?", body: h("p", {}, a.email || a.sub), word: "", action: "Remove" }))) return;
          try { await api("DELETE", `/v1/admins/${a.id}`); app.data.invalidate(); toast("Removed"); app.refresh(); } catch (e) { toast(e.message, true); }
        } }, "Remove") : null }], admins, { label: "Administrators", empty: "No administrators listed." }),
      manage ? h("div", { class: "row" }, field("Invite by e-mail", email, "binds to their first sign-in"), field("Role", role),
        h("button", { type: "button", class: "primary", onclick: async () => {
          try { await api("POST", "/v1/admins", { email: email.value.trim(), role: role.value }); app.data.invalidate(); toast("Invited"); app.refresh(); } catch (e) { toast(e.message, true); }
        } }, "Invite")) : h("p", { class: "hint" }, "Only an owner can change administrators.")) : null,
    scimCard,
    h("div", { class: "card" }, h("h2", {}, "What each role can do"), h("dl", { class: "kv" }, ROLES.flatMap(([, t, d]) => [h("dt", {}, t), h("dd", {}, d)]))));
}
function roleSel(app, a) {
  const s = h("select", { "aria-label": `Role of ${a.email || a.id}` }, ROLES.map(([v, t]) => h("option", { value: v, selected: v === a.role || (a.role === "viewer" && v === "auditor") }, t)));
  s.addEventListener("change", async () => {
    try { await api("PATCH", `/v1/admins/${a.id}`, { role: s.value }); app.data.invalidate(); toast("Role changed"); } catch (e) { toast(e.message, true); app.refresh(); }
  });
  return s;
}
