import { h, field, stat, dot, tag, ts, toast, clear, plural, download, table, kv, icon, btn, when } from "../dom.js";
import { api } from "../api.js";
import { act, ask, input, select } from "./deploy-ui.js";
export const title = "Computers";
const up = (s) => String(s || "").toUpperCase();
const KIND = { PASS: ["ok", "Good"], WARN: ["warn", "Could be better"], FAIL: ["bad", "Needs work"] };
export const health = (d) => KIND[up(d.ce_status)] || ["", "No report yet"];
const st = ([k, t]) => h("span", { class: "state " + (k === "warn" ? "" : k) }, t);
/** What every computer page shows when none has joined yet. */
export const noneYet = (app, what) => h("div", { class: "blank" }, h("h2", {}, "No computers yet"), h("p", {}, what), app.can("joincode.create") ? h("a", { class: "btn primary", href: "#/join" }, icon("plus"), "Add a computer") : null);

export async function view(app, id) {
  if (id) return one(app, id);
  const devs = await app.data.devices(), live = devs.filter((d) => d.status === "active");
  if (!devs.length) return noneYet(app, "Manage the Obuntu computers people in your organisation use: one set of rules, updates in the right order, and a security report. It is separate from the servers your apps run on.");
  const sec = live.filter((d) => d.security_updates_pending).length, bad = live.filter((d) => up(d.ce_status) === "FAIL").length;
  app.head({ sub: [plural(live.length, "computer"), bad ? `${bad} need${bad === 1 ? "s" : ""} work` : "none need work", sec ? `${sec} waiting for security updates` : "no security updates waiting"].join(", ") + "." });
  const q = input({ type: "search", placeholder: "Search by name, group or version", "aria-label": "Search computers" });
  const show = select({ "aria-label": "Show" }, [["", "All"], ["FAIL", "Needs work"], ["sec", "Security updates waiting"], ["quiet", "No report yet"], ["revoked", "Removed"]], "");
  const picked = new Set(), list = h("div", {}), bulk = h("div", {});
  let rows = devs;
  const draw = () => {
    const n = q.value.trim().toLowerCase(), s = show.value;
    rows = devs.filter((d) => (s === "revoked" ? d.status !== "active" : d.status === "active") && (s !== "FAIL" || up(d.ce_status) === "FAIL") && (s !== "sec" || d.security_updates_pending) && (s !== "quiet" || !KIND[up(d.ce_status)]) && (!n || [d.hostname, d.os_version, d.ring, ...d.groups].join(" ").toLowerCase().includes(n)));
    clear(list, table([
      ...(app.can("device.update") ? [{ head: "", cls: "pick", cell: (d) => h("input", { type: "checkbox", "aria-label": `Select ${d.hostname}`, checked: picked.has(d.id), onchange: (e) => { e.target.checked ? picked.add(d.id) : picked.delete(d.id); drawBulk(); } }) }] : []),
      { head: "Computer", cell: (d) => h("div", {}, h("a", { class: "host", href: `#/devices/${d.id}` }, d.hostname), h("div", { class: "sub" }, d.os_version || "")), sort: (d) => d.hostname },
      { head: "Security", cell: (d) => d.status !== "active" ? st(["", "Removed"]) : st(health(d)), sort: (d) => d.ce_status || "" },
      { head: "Updates", cell: (d) => d.security_updates_pending ? h("span", { class: "state bad" }, `${d.security_updates_pending} for security`) : d.updates_pending ? `${d.updates_pending} waiting` : d.updates_pending === 0 ? "Up to date" : "", sort: (d) => d.updates_pending ?? -1 },
      { head: "Groups", cell: (d) => h("span", { class: "sub" }, d.groups.join(", ") || "none") },
      { head: "Last seen", cell: (d) => ts(d.last_seen), sort: (d) => d.last_seen || "" }], rows, { label: "Computers", empty: "Nothing matches.", onRow: (d) => app.go("devices/" + d.id) }));
  };
  const each = async (fn, done) => { for (const id of picked) await fn(id); app.data.invalidate(); toast(done); app.refresh(); };
  const drawBulk = () => clear(bulk, picked.size ? h("div", { class: "now" }, h("b", {}, `${picked.size} selected`), h("span", { class: "spacer" }),
    act("Add to a group", () => { const g = input({ required: true, placeholder: "finance" }); ask({ title: "Add to a group", fields: [field("Group", g)], ok: "Add", onok: () => each((id) => api("PATCH", `/v1/devices/${id}`, { groups: [...new Set([...devs.find((x) => x.id === id).groups, g.value.trim()])] }), "Added") }); }, { cls: "sm" }),
    act("Change wave", () => { const w = select({}, Object.keys(app.tenant.rings || {}).map((r) => [r, r])); ask({ title: "When do these get changes?", text: "Waves are set up under Updates.", fields: [field("Wave", w)], onok: () => each((id) => api("PATCH", `/v1/devices/${id}`, { ring: w.value }), "Changed") }); }, { cls: "sm" }),
    btn("Clear", () => { picked.clear(); draw(); drawBulk(); }, { cls: "sm ghost" })) : null);
  q.addEventListener("input", draw); show.addEventListener("change", draw); draw();
  app.actions(btn("Export", () => {
    const cell = (v) => { let s = v == null ? "" : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const cols = ["hostname", "status", "os_version", "ring", "key_type", "identity_mode", "directory_realm", "groups", "ce_status", "updates_pending", "security_updates_pending", "last_seen"];
    download("obuntu-computers.csv", "text/csv", [cols, ...rows.map((d) => cols.map((c) => c === "groups" ? d.groups.join(" ") : d[c]))].map((r) => r.map(cell).join(",")).join("\n") + "\n");
  }, { cls: "ghost" }), app.can("joincode.create") ? h("a", { class: "btn primary", href: "#/join" }, icon("plus"), "Add a computer") : null);
  return h("div", { class: "stack-y" }, h("div", { class: "row" }, h("div", { class: "grow" }, q), show), bulk, list);
}

/** What is wrong when a check fails. */
const CHECKS = { "CE-01": "Security updates don't come straight from Ubuntu", "CE-02": "Updates don't install by themselves", "CE-03": "Security updates are waiting", "CE-04": "The firewall is off", "CE-05": "Apps are not confined (AppArmor is off)", "CE-06": "Secure Boot is off", "CE-07": "The disk is not encrypted", "CE-08": "Administrator rights work without a password", "AV-01": "Malware protection is off", "OS-01": "Not a genuine Ubuntu base", "SY-01": "A system service has failed", "QL-01": "The vulnerability scanner is not running", "TRIVY-01": "Installed software was not checked for known holes" };
export const checkName = (id) => CHECKS[id] || id;

async function one(app, id) {
  const [d, actions] = await Promise.all([app.data.device(id), app.data.actions().catch(() => [])]);
  const ck = d.checkin || {}, checks = ck.checks || [], failed = checks.filter((c) => !c.pass), mine = actions.filter((a) => a.device_id === d.id), live = d.status === "active";
  const yes = (v, good = true) => v === undefined || v === null ? "Not reported" : v ? "Yes" : good ? h("span", { class: "state bad" }, "No") : "No";
  app.head({ title: d.hostname, back: ["devices", "Computers"], state: st(live ? health(d) : ["", "Removed"]), sub: `Joined ${when(d.enrolled_at)}, last seen ${when(d.last_seen)}` });
  const ring = select({}, Object.keys(app.tenant.rings || { standard: 0 }).map((r) => [r, r]), d.ring), groups = input({ value: d.groups.join(", "), placeholder: "finance, laptops" });
  if (live) app.actions(app.can("device.lock") ? h("a", { class: "btn", href: `#/support/${id}` }, "Lock or wipe") : null, app.can("device.revoke") ? act("Remove", () => { const n = input({ required: true });
    ask({ title: `Remove ${d.hostname}?`, text: "It stops getting rules and can only come back with a new code. Rules it already has stay until it leaves.", fields: [field(`Type ${d.hostname} to confirm`, n)], ok: "Remove", danger: true, onok: async () => { if (n.value !== d.hostname) throw new Error("That is not the name."); await api("DELETE", `/v1/devices/${id}`); app.data.invalidate(); toast("Removed"); app.go("devices"); } }); }, { cls: "ghost" }) : null);
  return h("div", { class: "stack-y wide" },
    h("section", {}, h("h2", { class: "sec-h" }, "Security"), checks.length ? [h("p", { class: "muted" }, failed.length ? `${checks.length - failed.length} of ${checks.length} checks are good. These are not:` : `All ${checks.length} checks are good.`),
      failed.length ? h("ul", { class: "rows" }, failed.map((c) => h("li", {}, h("div", { class: "rowlink still" }, h("span", { class: "state bad" }), h("span", { class: "row-main" }, h("b", {}, checkName(c.id))), tag(c.id))))) : null] : h("p", { class: "muted" }, "It has not sent a report yet. That happens within an hour of joining.")),
    h("section", {}, h("h2", { class: "sec-h" }, "Details"), kv([["Version", d.os_version || "Not reported"], ["Updates waiting", d.updates_pending == null ? "Not reported" : d.updates_pending ? `${d.updates_pending}, ${d.security_updates_pending ?? 0} for security` : "None"], ["Restart needed", yes(ck.reboot_required, false)], ["Disk encrypted", yes(ck.disk_encrypted)], ["Secure Boot", yes(ck.secure_boot)], ["Firewall", yes(ck.firewall_enabled)],
      ["Rules in force", d.policy_serial ? `Version ${d.policy_serial}` : "None yet"], ["People sign in with", d.identity_mode === "directory" ? `The directory ${d.directory_realm || ""}` : "An account on the computer"], ["Identity key", d.key_type === "tpm2" ? "In the security chip (TPM 2.0)" : "On disk"]])),
    app.can("device.update") && live ? h("section", { class: "form" }, h("h2", { class: "sec-h" }, "Groups and wave"), h("div", { class: "form-grid" }, field("Groups", groups, "Separate with commas. A group can have its own rules."), field("Wave", ring, "Decides when it gets changes.")),
      h("div", { class: "row" }, act("Save", async () => { await api("PATCH", `/v1/devices/${id}`, { ring: ring.value, groups: groups.value.split(",").map((x) => x.trim()).filter(Boolean) }); app.data.invalidate(); toast("Saved"); app.refresh(); }, { cls: "primary" }))) : null,
    mine.length ? h("section", {}, h("h2", { class: "sec-h" }, "Requests"), h("ul", { class: "rows" }, mine.map((a) => h("li", {}, h("div", { class: "rowlink still" }, h("span", { class: "row-main" }, h("b", {}, a.kind === "lock" ? "Lock the screen" : "Wipe"), h("span", { class: "sub" }, a.requested_by, " · ", ts(a.requested_at))), stat(a.state.replace(/_/g, " "))))))) : null);
}
