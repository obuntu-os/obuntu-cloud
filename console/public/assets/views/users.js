import { h, field, table, ts, toast, clear, groupsOf, plural, copyBtn, download } from "../dom.js";
import { api } from "../api.js";
import { act, ask, input, select, glyph } from "./deploy-ui.js";
export const title = "People";
const ROLES = [["owner", "Owner", "Everything, including who has access"], ["admin", "Administrator", "Apps, servers, computers and rules"], ["helpdesk", "Help desk", "Restart and deploy apps, add computers, lock a screen"], ["auditor", "Viewer", "Look at everything, change nothing"]];
const norm = (r) => (r === "viewer" ? "auditor" : r), roleOf = (r) => ROLES.find((x) => x[0] === norm(r)) || [r, r, ""];
const secret = (t) => h("div", { class: "cmd" }, h("pre", {}, t), copyBtn(t));

export async function view(app) {
  const manage = app.can("admins.manage"), opt = (c, f, d) => (c ? f().catch(() => d) : d), me = app.session.actor;
  const [devs, synced, admins, tokens, invites, plan] = await Promise.all([opt(app.can("devices.read"), app.data.devices, []), opt(app.can("devices.read"), app.data.groups, []), opt(app.can("admins.read"), app.data.admins, []), opt(manage, app.data.scimTokens, []), opt(manage, app.data.invites, []), opt(app.can("tenant.read"), app.data.plan, null)]);
  const open = invites.filter((i) => !i.accepted_at), byLink = app.session.via === "password", out = h("div", {});
  const invite = () => {
    const e = input({ type: "email", required: true, placeholder: "name@example.com" }), r = select({}, ROLES.map(([v, t, d]) => [v, `${t}: ${d.toLowerCase()}`]), "admin");
    const how = byLink ? null : select({}, [["sso", "Your organisation's sign-in"], ["link", "Their own password, with a link you send"]], "sso");
    ask({ title: "Invite someone", fields: [field("E-mail", e), field("What they may do", r), how ? field("They sign in with", how) : null], ok: "Invite", onok: async () => {
      if (how?.value === "sso") { await api("POST", "/v1/admins", { email: e.value.trim(), role: r.value }); app.data.invalidate(); toast("They can sign in now"); app.refresh(); return; }
      const x = await api("POST", "/v1/invites", { email: e.value.trim(), role: r.value }); app.data.invalidate();
      clear(out, h("div", { class: "stack-y" }, h("p", {}, h("b", {}, `Send this link to ${x.email}. `), "It works once, for a week, and is only shown now."), secret(`${app.session.server.origin}/#/invite/${x.token}`)));
    } });
  };
  if (manage) app.actions(act("Invite someone", invite, { cls: "primary", icon: "plus" }));
  const people = app.can("admins.read") ? h("ul", { class: "rows" }, admins.map((a) => { const who = a.email || a.sub || a.id, [, t, d] = roleOf(a.role), sel = select({ "aria-label": `Role of ${who}` }, ROLES.map(([v, l]) => [v, l]), norm(a.role));
    sel.addEventListener("change", async () => { try { await api("PATCH", `/v1/admins/${a.id}`, { role: sel.value }); app.data.invalidate(); toast("Changed"); app.refresh(); } catch (e) { toast(e.message, true); sel.value = norm(a.role); } });
    return h("li", {}, h("div", { class: "rowlink still" }, glyph(String(who), "database"), h("span", { class: "row-main" }, h("b", {}, who, who === me.email ? " (you)" : ""), h("span", { class: "sub" }, a.scim_managed ? `${d}. Managed by your identity provider` : d)), manage && a.id ? sel : t,
      manage && a.id ? act("Remove", () => ask({ title: `Remove ${who}?`, text: "They can't sign in here any more, starting now.", ok: "Remove", danger: true, onok: async () => { await api("DELETE", `/v1/admins/${a.id}`); app.data.invalidate(); app.refresh(); } }), { cls: "sm ghost" }) : null)); })) : h("p", { class: "muted" }, "Your role can't see who has access.");
  const groups = synced.length ? synced : [...groupsOf(devs.filter((d) => d.status === "active")).entries()].map(([name, ds]) => ({ name, devices: ds.map((d) => d.hostname) }));
  const more = (t, ...k) => h("details", { class: "more" }, h("summary", {}, t), h("div", { class: "form" }, k));
  const scim = `${app.session.server.origin}/scim/v2`, tok = h("div", {});
  return h("div", { class: "stack-y wide" }, out, people,
    open.length ? h("section", {}, h("h2", { class: "sec-h" }, "Invited, not here yet"), h("ul", { class: "rows" }, open.map((i) => h("li", {}, h("div", { class: "rowlink still" }, h("span", { class: "row-main" }, h("b", {}, i.email), h("span", { class: "sub" }, `${roleOf(i.role)[1]} · ${i.expired ? "the link has expired" : "until " + new Date(i.expires_at).toLocaleDateString()}`)), act("Withdraw", async () => { await api("DELETE", `/v1/invites/${i.id}`); app.data.invalidate(); app.refresh(); }, { cls: "sm" })))))) : null,
    groups.length ? h("section", {}, h("h2", { class: "sec-h" }, "Groups of computers"), h("ul", { class: "rows" }, groups.map((g) => h("li", {}, h("a", { class: "rowlink", href: `#/policy?group=${encodeURIComponent(g.name)}` }, h("span", { class: "row-main" }, h("b", {}, g.display_name || g.name), h("span", { class: "sub" }, g.devices.slice(0, 6).join(", ") || "No computers")), h("span", { class: "sub" }, plural(g.devices.length, "computer"))))))) : null,
    plan?.saas_mode ? planBox(app, plan) : null,
    manage ? more("Take people and groups from your identity provider", h("p", { class: "muted" }, "For Microsoft Entra, Okta and others that support SCIM 2.0. People who leave there lose access here at once."), field("Address", secret(scim)), tok,
      tokens.length ? table([{ head: "Token", cell: (t) => t.label || "Without a name" }, { head: "Last used", cell: (t) => t.last_used_at ? ts(t.last_used_at) : "Never" }, { head: "Valid until", cell: (t) => new Date(t.expires_at).toLocaleDateString() + (t.expired ? " (expired)" : "") }, { head: "", cls: "act", cell: (t) => act("Revoke", async () => { await api("DELETE", `/v1/scim/tokens/${t.id}`); app.data.invalidate(); app.refresh(); }, { cls: "sm" }) }], tokens, { label: "SCIM tokens" }) : null,
      h("div", { class: "row" }, act("Make a token", () => { const l = input({ maxlength: 80, placeholder: "Entra" }), d = input({ type: "number", min: 1, max: 730, value: "365" }); ask({ title: "New token", fields: [field("Name", l), field("Valid for this many days", d)], ok: "Make", onok: async () => { const r = await api("POST", "/v1/scim/tokens", { label: l.value.trim(), ttl_days: Number(d.value) }); app.data.invalidate(); clear(tok, field("Token, only shown now", secret(r.token))); } }); }))) : null,
    app.can("tenant.manage") ? more("Your data", h("p", { class: "muted" }, "Everything this service holds about your organisation. The backup is encrypted with post-quantum methods (ML-KEM-768 and AES-256) and signed."),
      h("div", { class: "row" }, act("Download everything", async () => { download("obuntu-cloud-export.json", "application/json", JSON.stringify(await api("GET", "/v1/tenant/gdpr/export"), null, 2)); }, {}), act("Download an encrypted backup", async () => { download("obuntu-cloud-backup.json", "application/json", JSON.stringify(await api("POST", "/v1/tenant/backup", {}), null, 2)); toast("Keep the recovery secret in this file somewhere safe"); }, {})),
      app.session.server.saas_mode ? h("div", { class: "row" }, h("span", { class: "muted" }, "Support staff can't see your data unless you allow it."), act("Allow for 24 hours", async () => { await api("POST", "/v1/tenant/support-grant", { hours: 24 }); toast("Allowed for 24 hours"); }, { cls: "sm" }), act("Stop now", async () => { await api("DELETE", "/v1/tenant/support-grant"); toast("Support can no longer look"); }, { cls: "sm" })) : null,
      h("div", { class: "row line" }, act("Delete this organisation…", () => { const n = input({ required: true }); ask({ title: `Delete ${app.tenant.name}?`, text: "All computers, rules, apps, servers, reports and logs are removed here, for good. What runs on your own servers keeps running.", fields: [field(`Type ${app.tenant.name} to confirm`, n)], ok: "Delete everything", danger: true, onok: async () => { await api("DELETE", "/v1/tenant/gdpr/erase", { confirm: n.value }); location.hash = ""; location.reload(); } }); }, { cls: "danger" }))) : null);
}
function planBox(app, plan) {
  const s = select({}, (plan.available_plans || []).map((p) => [p.id, p.label]), plan.plan);
  return h("section", { class: "form" }, h("h2", { class: "sec-h" }, "Plan"), h("p", { class: "muted" }, `${plural(plan.active_devices, "computer")}; the first ${plan.free_devices ?? 5} are free.`), app.can("tenant.manage") ? h("div", { class: "row" }, s, act(plan.stripe_enabled ? "Continue to payment" : "Change plan", async () => {
    if (plan.stripe_enabled && s.value !== "free") { const r = await api("POST", "/v1/billing/checkout", { plan: s.value }); if (r.url) location.href = r.url; return; }
    await api("PATCH", "/v1/tenant/plan", { plan: s.value }); app.data.invalidate(); toast("Changed"); app.refresh(); }, { cls: "primary" })) : null);
}
