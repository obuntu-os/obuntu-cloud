import { h, field, table, pill, stat, ts, toast, confirmTyped, banner, clear, groupsOf, card, icon, btn, copyBtn, download } from "../dom.js";
import { api } from "../api.js";
export const title = "Users & groups";
export const subtitle = "Console administrators, directory and SCIM groups, and automated provisioning.";
const ROLES = [["owner", "Owner", "Everything, including who the administrators are"], ["admin", "Administrator", "Devices and policy; not administrators"],
  ["helpdesk", "Help desk", "Look at computers, hand out join codes, lock a screen"], ["auditor", "Auditor", "Read-only, including the audit log"]];
const norm = (r) => (r === "viewer" ? "auditor" : r);
const roleName = (r) => (ROLES.find((x) => x[0] === norm(r)) || [r, r])[1];

export async function view(app) {
  const manage = app.can("admins.manage");
  const [devs, syncedGroups, admins, tokens, invites, plan, platform] = await Promise.all([
    app.can("devices.read") ? app.data.devices() : [],
    app.can("devices.read") ? app.data.groups().catch(() => null) : null,
    app.can("admins.read") ? app.data.admins().catch(() => []) : [],
    manage ? app.data.scimTokens().catch(() => []) : [],
    manage ? app.data.invites().catch(() => []) : [],
    app.can("tenant.read") ? app.data.plan().catch(() => null) : null,
    app.session.actor?.platform_admin ? api("GET", "/v1/platform/tenants").catch(() => null) : null,
  ]);
  const groupRows = syncedGroups ?? [...groupsOf(devs.filter((d) => d.status === "active")).entries()].map(([name, ds]) => ({
    name, display_name: name, source: "devices", mapped_role: null, devices: ds.map((d) => d.hostname),
  }));

  // role matrix strip
  const strip = h("div", { class: "roles" }, ROLES.map(([r, t, d]) => {
    const n = admins.filter((a) => norm(a.role) === r).length;
    return h("div", { class: "role-c" + (norm(app.tenant.role) === r ? " me" : "") },
      h("div", { class: "role-h" }, h("span", { class: "role-b r-" + r }, t), app.can("admins.read") ? h("span", { class: "role-n" }, String(n)) : null),
      h("p", {}, d), norm(app.tenant.role) === r ? h("span", { class: "sub" }, "Your role") : null);
  }));

  // administrators
  const email = h("input", { type: "email", placeholder: "name@example.com", "aria-label": "E-mail" });
  const role = h("select", { "aria-label": "Role" }, ROLES.map(([v, t]) => h("option", { value: v, selected: v === "admin" }, t)));
  const adminsCard = app.can("admins.read") ? card("Administrator seats", { icon: "users", count: admins.length, flush: true,
    sub: manage ? "Invites bind to the person's first sign-in." : "Only an owner can change administrators." },
    manage ? h("div", { class: "toolbar inset" }, h("div", { class: "search" }, icon("plus"), email), role,
      btn("Invite", async () => {
        try { await api("POST", "/v1/admins", { email: email.value.trim(), role: role.value }); app.data.invalidate(); toast("Invited"); app.refresh(); } catch (e) { toast(e.message, true); }
      }, { cls: "primary" })) : null,
    table([{ head: "Administrator", cell: (a) => h("div", { class: "host-c" }, h("span", { class: "avatar sm", "aria-hidden": "true" }, String(a.email || a.sub || a.id || "?").slice(0, 1).toUpperCase()),
        h("div", {}, h("span", {}, a.email || a.sub || a.id), a.scim_managed ? h("span", { class: "sub" }, " · SCIM managed") : null)), sort: (a) => a.email || a.sub || "" },
      { head: "Role", cell: (a) => manage && a.id ? roleSel(app, a) : h("span", { class: "role-b r-" + norm(a.role) }, roleName(a.role)), sort: (a) => norm(a.role) },
      { head: "Source", cell: (a) => a.scim_managed ? pill("SCIM", "info") : pill("Console") },
      { head: "", cls: "act", cell: (a) => manage && a.id ? btn("Remove", async () => {
        if (!(await confirmTyped({ title: "Remove this administrator?", body: h("p", {}, a.email || a.sub), word: "", action: "Remove" }))) return;
        try { await api("DELETE", `/v1/admins/${a.id}`); app.data.invalidate(); toast("Removed"); app.refresh(); } catch (e) { toast(e.message, true); }
      }, { cls: "danger sm" }) : null }], admins, { label: "Administrators", empty: "No administrators listed." })) : null;

  // SCIM provisioning
  const scimUrl = `${app.session.server.origin}/scim/v2`;
  const tokLabel = h("input", { type: "text", maxlength: 80, placeholder: "Entra ID / Okta SCIM", "aria-label": "SCIM connector label" });
  const tokDays = h("input", { type: "number", min: 1, max: 730, value: 365, "aria-label": "Token lifetime in days" });
  const tokOut = h("div", {});
  const scimCard = manage ? card("SCIM 2.0 provisioning", { icon: "link", sub: "Synchronise policy groups and administrator seats from your identity provider." },
    h("div", { class: "endpoint" }, h("span", { class: "lbl" }, "Base URL"), h("code", { class: "mono" }, scimUrl), copyBtn(scimUrl)),
    h("div", { class: "form-row" }, field("Connector label", tokLabel), field("Valid for (days)", tokDays),
      h("div", { class: "f end" }, btn("Create bearer token", async () => {
        try {
          const r = await api("POST", "/v1/scim/tokens", { label: tokLabel.value.trim(), ttl_days: Number(tokDays.value) });
          app.data.invalidate();
          clear(tokOut, banner("Copy this bearer token now; it is shown once.", "warn"), h("div", { class: "secret" }, h("code", {}, r.token), copyBtn(r.token)));
          toast("SCIM token created");
        } catch (e) { toast(e.message, true); }
      }, { cls: "primary", icon: "key" }))),
    tokOut,
    h("div", { class: "card-sub" }, table([
      { head: "Token", cell: (t) => h("span", {}, t.label || "Unlabelled") },
      { head: "Last used", cell: (t) => t.last_used_at ? ts(t.last_used_at) : h("span", { class: "sub" }, "Never") },
      { head: "Expires", cell: (t) => h("span", { class: "mono" }, new Date(t.expires_at).toLocaleDateString()) },
      { head: "State", cell: (t) => stat(t.expired ? "Expired" : "Active", t.expired ? "bad" : "ok") },
      { head: "", cls: "act", cell: (t) => btn("Revoke", async () => {
        if (!(await confirmTyped({ title: "Revoke this SCIM token?", body: h("p", {}, t.label || t.id), word: "", action: "Revoke" }))) return;
        try { await api("DELETE", `/v1/scim/tokens/${t.id}`); app.data.invalidate(); toast("SCIM token revoked"); app.refresh(); } catch (e) { toast(e.message, true); }
      }, { cls: "danger sm" }) }], tokens, { label: "SCIM tokens", empty: "No SCIM tokens created yet." }))) : null;

  const groupsCard = card("Directory & SCIM groups", { icon: "layers", count: groupRows.length, flush: !!groupRows.length, sub: "Groups target policy; assign them on computers or sync them over SCIM 2.0." },
    table([
      { head: "Group", cell: (g) => h("span", { class: "gname" }, h("strong", {}, g.name), g.display_name && g.display_name !== g.name ? h("span", { class: "sub" }, g.display_name) : null), sort: (g) => g.name },
      { head: "Source", cell: (g) => g.source !== "devices" ? pill("SCIM", "info") : pill("Computers") },
      { head: "Console role", cell: (g) => g.mapped_role ? h("span", { class: "role-b r-" + norm(g.mapped_role) }, roleName(g.mapped_role)) : h("span", { class: "sub" }, "none") },
      { head: "Computers", num: true, cell: (g) => g.devices.length, sort: (g) => g.devices.length },
      { head: "Members", cell: (g) => g.devices.length ? h("span", { class: "sub" }, g.devices.slice(0, 6).join(", ") + (g.devices.length > 6 ? ` and ${g.devices.length - 6} more` : "")) : h("span", { class: "sub" }, "-") },
      { head: "", cls: "act", cell: () => app.can("policy.read") ? h("a", { class: "btn sm ghost", href: "#/policy/groups" }, "Permissions", icon("chevron")) : null }],
    groupRows, { label: "Groups", empty: "No groups yet. Add computers to a group from Devices & inventory or sync groups over SCIM 2.0." }));

  // Team invitations (one-time onboarding links for built-in accounts)
  const invEmail = h("input", { type: "email", placeholder: "teammate@company.com", "aria-label": "Invite e-mail" });
  const invRole = h("select", { "aria-label": "Invite role" }, ROLES.map(([v, t]) => h("option", { value: v, selected: v === "admin" }, t)));
  const invOut = h("div", {});
  const invitesCard = manage ? card("Team invite links", { icon: "plus", count: invites.filter((i) => !i.accepted_at && !i.expired).length,
    sub: "Generate a one-time onboarding link so teammates can create an account and join this organisation without an external IdP." },
    h("div", { class: "form-row" }, field("Teammate e-mail", invEmail), field("Role", invRole),
      h("div", { class: "f end" }, btn("Create invite link", async () => {
        try {
          const r = await api("POST", "/v1/invites", { email: invEmail.value.trim(), role: invRole.value });
          app.data.invalidate();
          const link = `${app.session.server.origin}/#/invite/${r.token}`;
          clear(invOut, banner("Share this one-time link with the invitee; it is shown once.", "warn"),
            h("div", { class: "secret" }, h("code", {}, link), copyBtn(link)));
          toast("Invite link created");
        } catch (e) { toast(e.message, true); }
      }, { cls: "primary", icon: "link" }))),
    invOut,
    h("div", { class: "card-sub" }, table([
      { head: "E-mail", cell: (i) => i.email },
      { head: "Role", cell: (i) => h("span", { class: "role-b r-" + norm(i.role) }, roleName(i.role)) },
      { head: "State", cell: (i) => i.accepted_at ? stat("Accepted", "ok") : i.expired ? stat("Expired", "bad") : stat("Pending", "warn") },
      { head: "Expires", cell: (i) => h("span", { class: "mono" }, new Date(i.expires_at).toLocaleDateString()) },
      { head: "", cls: "act", cell: (i) => !i.accepted_at ? btn("Revoke", async () => {
        try { await api("DELETE", `/v1/invites/${i.id}`); app.data.invalidate(); toast("Invite revoked"); app.refresh(); } catch (e) { toast(e.message, true); }
      }, { cls: "danger sm" }) : null }], invites, { label: "Team invites", empty: "No invite links created yet." }))) : null;

  // SaaS Plan, usage metering (first 5 devices free), and BYO-server/AD management info (hidden in self-hosted mode)
  const planSel = plan?.saas_mode ? h("select", { "aria-label": "Plan" },
    (plan.available_plans || []).map((p) => h("option", { value: p.id, selected: p.id === plan.plan }, p.label))) : null;
  const planCard = plan?.saas_mode ? card("Plan, usage & connected infrastructure", { icon: "org",
    sub: `First ${plan.free_devices ?? 5} devices are free. ${plan.active_devices} active (${plan.billable_devices ?? 0} billable) · ${plan.usage?.checkins ?? 0} server check-ins in ${plan.usage?.month || "this month"}. Connect your own Obuntu Directory, AD, or servers via --with-directory and manage them from this panel.` },
    app.can("tenant.manage") ? h("div", { class: "form-row" }, field("Subscription tier", planSel),
      h("div", { class: "f end" }, btn(plan.stripe_enabled ? "Continue to Stripe Checkout" : "Update plan", async () => {
        try {
          if (plan.stripe_enabled && (planSel.value === "usage" || planSel.value === "team" || planSel.value === "enterprise")) {
            const r = await api("POST", "/v1/billing/checkout", { plan: planSel.value });
            if (r.url) location.href = r.url;
            return;
          }
          await api("PATCH", "/v1/tenant/plan", { plan: planSel.value }); app.data.invalidate(); toast("Plan updated"); app.refresh();
        } catch (e) { toast(e.message, true); }
      }, { cls: "primary" }))) : null) : null;

  // Platform Super-Admin card (visible only to PLATFORM_ADMIN_EMAILS)
  const platformCard = platform ? card("Platform super-admin · All organisations", { icon: "lock", count: platform.tenants.length, flush: !!platform.tenants.length,
    sub: `All companies on this SaaS control plane (${platform.month}). First ${platform.free_devices} devices free per company.` },
    table([
      { head: "Company", cell: (t) => h("span", {}, h("strong", {}, t.name), t.suspended ? " " : "", t.suspended ? pill("Suspended", "bad") : null), sort: (t) => t.name },
      { head: "Plan", cell: (t) => pill(t.plan, t.plan === "free" ? "" : "info") },
      { head: "Devices", num: true, cell: (t) => `${t.active_devices} (${t.billable_devices} billable)` },
      { head: "Check-ins", num: true, cell: (t) => String(t.usage?.checkins ?? 0) },
      { head: "Billing e-mail", cell: (t) => t.billing_email || "-" },
      { head: "", cls: "act", cell: (t) => btn(t.suspended ? "Restore" : "Suspend", async () => {
        try { await api("PATCH", `/v1/platform/tenants/${t.id}`, { suspended: !t.suspended }); toast(t.suspended ? "Restored" : "Suspended"); app.refresh(); } catch (e) { toast(e.message, true); }
      }, { cls: t.suspended ? "sm" : "danger sm" }) }],
    platform.tenants, { label: "All organisations", empty: "No organisations yet." })) : null;

  // GDPR, Post-Quantum Backups (ML-KEM-768 + ML-DSA-65), and Consent-Gated Support Access
  const gdprCard = app.can("tenant.manage") ? card("GDPR, post-quantum backups & support privacy", { icon: "compliance",
    sub: "ML-KEM-768 + AES-256-GCM encrypted backups signed with ML-DSA-65. Platform operators cannot view your devices or policies unless you explicitly grant time-limited support access." },
    h("div", { class: "row" },
      btn("Export GDPR data (JSON)", async () => {
        try { const r = await api("GET", "/v1/tenant/gdpr/export"); download("obuntu-gdpr-export.json", "application/json", JSON.stringify(r, null, 2)); toast("GDPR export downloaded"); } catch (e) { toast(e.message, true); }
      }, { icon: "download" }),
      btn("Download PQ encrypted backup", async () => {
        try { const r = await api("POST", "/v1/tenant/backup", {}); download("obuntu-pq-backup.json", "application/json", JSON.stringify(r, null, 2)); toast("ML-KEM-768 + ML-DSA-65 backup downloaded"); } catch (e) { toast(e.message, true); }
      }, { icon: "lock" }),
      btn("Grant 24h support access", async () => {
        try { await api("POST", "/v1/tenant/support-grant", { hours: 24 }); toast("24h support access granted (audited)"); } catch (e) { toast(e.message, true); }
      }, {}),
      btn("Revoke support access", async () => {
        try { await api("DELETE", "/v1/tenant/support-grant"); toast("Support access revoked"); } catch (e) { toast(e.message, true); }
      }, {}),
      btn("Erase organisation (GDPR Art. 17)", async () => {
        if (!(await confirmTyped({ title: `Erase ${app.tenant.name}?`, word: app.tenant.name, action: "Erase all data",
          body: h("p", {}, "Cryptographically shreds all signing keys and permanently deletes all devices, policies, archives, and audit logs.") }))) return;
        try { await api("DELETE", "/v1/tenant/gdpr/erase", { confirm: app.tenant.name }); toast("Organisation erased"); location.hash = ""; app.refresh(); } catch (e) { toast(e.message, true); }
      }, { cls: "danger" }))) : null;

  return h("div", { class: "stack-y" }, strip, platformCard, planCard, gdprCard, adminsCard, invitesCard, groupsCard, scimCard);
}
function roleSel(app, a) {
  const s = h("select", { class: "sm", "aria-label": `Role of ${a.email || a.id}` }, ROLES.map(([v, t]) => h("option", { value: v, selected: v === norm(a.role) }, t)));
  s.addEventListener("change", async () => {
    try { await api("PATCH", `/v1/admins/${a.id}`, { role: s.value }); app.data.invalidate(); toast("Role changed"); } catch (e) { toast(e.message, true); app.refresh(); }
  });
  return s;
}
