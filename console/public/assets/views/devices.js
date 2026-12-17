import { h, field, table, pill, stat, dot, tag, ts, toast, clear, plural, download, card, kv, seg, drawer, icon, btn, empty, when } from "../dom.js";
import { api } from "../api.js";
export const title = "Devices & inventory";
export const subtitle = "Every enrolled computer, its hardware trust, identity and security posture.";
const up = (s) => String(s || "").toUpperCase();
const ceKind = (s) => (s = up(s), s === "PASS" ? "ok" : s === "FAIL" ? "bad" : s === "WARN" ? "warn" : "");
const ceText = (s) => (s = up(s), s === "PASS" ? "Passing" : s === "FAIL" ? "Failing" : s === "WARN" ? "Warnings" : "No report");
const keyBadge = (d) => h("span", { class: "badge" + (d.key_type === "tpm2" ? " ok" : "") }, icon(d.key_type === "tpm2" ? "chip" : "key"), d.key_type === "tpm2" ? "TPM 2.0" : "Software");
const idBadge = (d) => h("span", { class: "badge" + (d.identity_mode === "directory" ? " info" : "") }, icon(d.identity_mode === "directory" ? "org" : "users"), d.identity_mode === "directory" ? `Directory${d.directory_realm ? " · " + d.directory_realm : ""}` : "Local");

export async function view(app, arg) {
  if (arg) return h("div", {}, h("p", {}, h("a", { class: "back", href: "#/devices" }, "← All computers")), await inspector(app, arg, true));
  const devs = await app.data.devices();
  const filt = { ring: "", posture: "" };
  const q = h("input", { type: "search", placeholder: "Search hostname, OS, group…", "aria-label": "Search computers" });
  const st = h("select", { "aria-label": "Status" }, [["", "All statuses"], ["active", "Joined"], ["revoked", "Removed"]].map(([v, t]) => h("option", { value: v }, t)));
  const grp = h("select", { "aria-label": "Group" }, [h("option", { value: "" }, "All groups"), ...[...new Set(devs.flatMap((d) => d.groups))].sort().map((g) => h("option", { value: g }, g))]);
  const rings = [...new Set([...Object.keys(app.tenant.rings || {}), ...devs.map((d) => d.ring)])];
  const ringSeg = seg([["", "All"], ...rings.map((r) => [r, r[0].toUpperCase() + r.slice(1)])], "", (v) => { filt.ring = v; draw(); }, "Ring");
  const postureSel = h("select", { "aria-label": "Posture" }, [["", "Any posture"], ["PASS", "Passing"], ["WARN", "Warnings"], ["FAIL", "Failing"], ["unknown", "No report"]].map(([v, t]) => h("option", { value: v }, t)));
  postureSel.addEventListener("change", () => { filt.posture = postureSel.value; draw(); });
  const picked = new Set();
  const list = h("div", {}), bulk = h("div", { class: "bulk" }), count = h("span", { class: "count-l", role: "status" });
  let shownRows = devs;
  const open = (d) => openInspector(app, d.id);
  const draw = () => {
    const needle = q.value.trim().toLowerCase();
    const rows = devs.filter((d) => (!st.value || d.status === st.value) && (!filt.ring || d.ring === filt.ring) && (!grp.value || d.groups.includes(grp.value))
      && (!filt.posture || (filt.posture === "unknown" ? !["PASS", "WARN", "FAIL"].includes(up(d.ce_status)) : up(d.ce_status) === filt.posture))
      && (!needle || [d.hostname, d.os_version, d.ring, d.key_type, d.directory_realm, d.id, ...d.groups].join(" ").toLowerCase().includes(needle)));
    shownRows = rows;
    clear(count, `${plural(rows.length, "computer")} of ${devs.length}`);
    clear(list, table([
      ...(app.can("device.update") ? [{ head: "", cls: "pick", cell: (d) => h("input", { type: "checkbox", "aria-label": `Select ${d.hostname}`, checked: picked.has(d.id), onchange: (e) => { e.target.checked ? picked.add(d.id) : picked.delete(d.id); drawBulk(); } }) }] : []),
      { head: "Computer", cell: (d) => h("div", { class: "host-c" }, dot(d.status !== "active" ? "" : ceKind(d.ce_status) || "none", d.status !== "active" ? "Removed" : ceText(d.ce_status)),
        h("div", {}, h("a", { class: "host", href: `#/devices/${d.id}`, onclick: (e) => { e.preventDefault(); open(d); } }, d.hostname), h("div", { class: "sub mono" }, d.id.slice(0, 12)))), sort: (d) => d.hostname },
      { head: "OS / kernel", cell: (d) => h("div", {}, d.os_version || "-", h("div", { class: "sub" }, d.status === "active" ? `serial ${d.policy_serial ?? "none"}` : "removed")), sort: (d) => d.os_version || "" },
      { head: "Ring", cell: (d) => h("span", { class: "ring r-" + d.ring }, d.ring), sort: (d) => d.ring },
      { head: "Hardware", cell: keyBadge, sort: (d) => d.key_type || "software" },
      { head: "Identity", cell: idBadge, sort: (d) => d.identity_mode || "" },
      { head: "Groups", cell: (d) => d.groups.length ? h("span", { class: "tags" }, d.groups.slice(0, 3).map((g) => h("span", { class: "gtag" }, g)), d.groups.length > 3 ? h("span", { class: "sub" }, `+${d.groups.length - 3}`) : null) : h("span", { class: "sub" }, "none") },
      { head: "Posture", cell: (d) => stat(ceText(d.ce_status), ceKind(d.ce_status)), sort: (d) => d.ce_status },
      { head: "Updates", num: true, cell: (d) => d.updates_pending == null ? "-" : h("span", {}, String(d.updates_pending), d.security_updates_pending ? h("span", { class: "sec" }, `${d.security_updates_pending} sec`) : null), sort: (d) => d.updates_pending ?? -1 },
      { head: "Last seen", cell: (d) => ts(d.last_seen), sort: (d) => d.last_seen || "" }], rows, { label: "Computers", empty: "No computers match these filters.", onRow: open }));
  };
  const exportCsv = () => {
    const cell = (v) => { let s = v == null ? "" : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const head = ["hostname", "status", "os_version", "ring", "key_type", "identity_mode", "directory_realm", "groups", "ce_status", "updates_pending", "security_updates_pending", "last_seen"];
    const lines = [head, ...shownRows.map((d) => [d.hostname, d.status, d.os_version, d.ring, d.key_type, d.identity_mode, d.directory_realm, d.groups.join(" "), d.ce_status, d.updates_pending, d.security_updates_pending, d.last_seen])];
    download("obuntu-devices.csv", "text/csv", lines.map((r) => r.map(cell).join(",")).join("\n") + "\n");
  };
  const drawBulk = () => {
    if (!app.can("device.update")) return clear(bulk);
    const ringTo = h("select", { "aria-label": "Move to ring" }, Object.keys(app.tenant.rings || {}).map((r) => h("option", { value: r }, r)));
    const grpTo = h("input", { type: "text", placeholder: "group name", "aria-label": "Group to add" });
    const each = async (fn, done) => { try { await Promise.all([...picked].map((id) => fn(id))); app.data.invalidate(); toast(done); app.refresh(); } catch (e) { toast(e.message, true); } };
    clear(bulk, h("span", { class: "bulk-n" }, `${picked.size} selected`),
      btn("Select shown", () => { for (const d of shownRows) picked.add(d.id); draw(); drawBulk(); }, { cls: "ghost sm" }),
      picked.size ? btn("Clear", () => { picked.clear(); draw(); drawBulk(); }, { cls: "ghost sm" }) : null,
      h("span", { class: "sep", "aria-hidden": "true" }),
      ringTo, btn("Move to ring", () => each((id) => api("PATCH", `/v1/devices/${id}`, { ring: ringTo.value }), "Ring changed"), { cls: "sm", disabled: !picked.size }),
      grpTo, btn("Add to group", () => each(async (id) => {
        const d = devs.find((x) => x.id === id); await api("PATCH", `/v1/devices/${id}`, { groups: [...new Set([...d.groups, grpTo.value.trim()])] }); }, "Group added"), { cls: "sm", disabled: !picked.size }));
  };
  q.addEventListener("input", draw); st.addEventListener("change", draw); grp.addEventListener("change", draw);
  draw(); drawBulk();
  app.actions(btn("Export CSV", exportCsv, { icon: "download" }), app.can("joincode.create") ? h("a", { class: "btn primary", href: "#/join" }, icon("plus"), "Enrol computer") : null);
  return h("div", { class: "stack-y" },
    h("section", { class: "card grid-card" },
      h("div", { class: "toolbar" }, h("div", { class: "search" }, icon("search"), q), ringSeg, postureSel, grp, st, h("span", { class: "spacer" }), count),
      bulk, list));
}

async function openInspector(app, id) {
  const d0 = (await app.data.devices()).find((x) => x.id === id);
  const body = h("div", {}, h("div", { class: "loading" }, h("span", { class: "spin", "aria-hidden": "true" }), "Loading…"));
  drawer({ label: `Computer ${d0?.hostname || id}`, title: h("div", { class: "host-c lg" }, dot(ceKind(d0?.ce_status) || "none"), h("div", {}, h("h2", {}, d0?.hostname || id), h("div", { class: "sub mono" }, id))),
    actions: h("a", { class: "btn sm ghost", href: `#/devices/${id}` }, "Full page"), body });
  try { clear(body, await inspector(app, id, false)); } catch (e) { clear(body, empty(e.message || "Could not load this computer.")); }
}

/** Device detail: inventory, CE-* checks, pending actions, groups and quick controls. */
async function inspector(app, id, page) {
  const [d, actions] = await Promise.all([app.data.device(id), app.can("devices.read") ? app.data.actions().catch(() => []) : []]);
  const ck = d.checkin || {};
  const yes = (v) => v === true ? stat("Yes", "ok") : v === false ? stat("No", "bad") : h("span", { class: "sub" }, "unknown");
  const checks = ck.checks || [];
  const passN = checks.filter((c) => c.pass).length;
  const mine = actions.filter((a) => a.device_id === d.id);
  const ringSel = h("select", { "aria-label": "Ring" }, Object.keys(app.tenant.rings || { standard: 0 }).map((r) => h("option", { value: r, selected: r === d.ring }, r)));
  const groups = h("input", { type: "text", value: d.groups.join(", "), "aria-label": "Groups" });
  const STATE = { queued: ["Queued", "info"], delivered: ["Waiting local approval", "warn"], approved_locally: ["Approved at computer", "warn"], declined_locally: ["Declined", ""], completed: ["Completed", "ok"], cancelled: ["Cancelled", ""] };
  return h("div", { class: "inspector" + (page ? " page-mode" : "") },
    page ? h("div", { class: "insp-head" }, h("div", { class: "host-c lg" }, dot(ceKind(d.ce_status) || "none"), h("div", {}, h("h2", {}, d.hostname), h("div", { class: "sub mono" }, d.id)))) : null,
    h("div", { class: "insp-sum" },
      h("div", {}, h("span", { class: "lbl" }, "Status"), stat(d.status === "active" ? "Joined" : "Removed", d.status === "active" ? "ok" : "")),
      h("div", {}, h("span", { class: "lbl" }, "Posture"), stat(ceText(d.ce_status), ceKind(d.ce_status))),
      h("div", {}, h("span", { class: "lbl" }, "Hardware"), keyBadge(d)),
      h("div", {}, h("span", { class: "lbl" }, "Identity"), idBadge(d))),
    h("p", { class: "sub" }, `Joined ${when(d.enrolled_at)} · last seen ${when(d.last_seen)}`),
    h("div", { class: page ? "cols" : "stack-y" },
      card("Inventory", { icon: "devices" }, kv([
        ["Obuntu", d.os_version || "-"], ["Kernel", h("span", { class: "mono" }, ck.kernel || "-")], ["Architecture", h("span", { class: "mono" }, ck.arch || "-")],
        ["Client", h("span", { class: "mono" }, ck.client_version || "-")], ["Policy serial", h("span", { class: "mono" }, String(d.policy_serial ?? "none yet"))], ["Ring", h("span", { class: "ring r-" + d.ring }, d.ring)],
        ["Updates waiting", d.updates_pending == null ? "-" : `${d.updates_pending} (${d.security_updates_pending ?? 0} security)`],
        ["Restart needed", yes(ck.reboot_required)], ["Disk encrypted", yes(ck.disk_encrypted)], ["Secure Boot", yes(ck.secure_boot)], ["Firewall", yes(ck.firewall_enabled)]])),
      card("Security checks", { icon: "compliance", count: checks.length ? `${passN}/${checks.length}` : null, flush: !!checks.length },
        checks.length ? h("ul", { class: "checks" }, checks.map((c) => h("li", {}, dot(c.pass ? "ok" : "bad"), h("code", { class: "tag" }, c.id), h("span", { class: "spacer" }), stat(c.pass ? "Pass" : "Fail", c.pass ? "ok" : "bad"))))
          : empty("No report yet."))),
    card("Pending & recent actions", { icon: "support", count: mine.length || null, flush: !!mine.length },
      mine.length ? table([{ head: "When", cell: (a) => ts(a.requested_at) }, { head: "Action", cell: (a) => pill(a.kind === "lock" ? "Lock" : "Wipe", a.kind === "lock" ? "info" : "bad") },
        { head: "Status", cell: (a) => { const [t, k] = STATE[a.state] || [a.state, ""]; return stat(t, k); } }, { head: "By", cell: (a) => a.requested_by }], mine, { label: "Actions for this computer", dense: true })
        : empty("No remote actions for this computer.")),
    app.can("device.update") && d.status === "active" ? card("Ring & groups", { icon: "layers" },
      h("div", { class: "form-row" }, field("Update ring", ringSel), field("Groups", groups, "separate with commas")),
      h("div", { class: "row end" }, btn("Save", async () => {
        try { await api("PATCH", `/v1/devices/${id}`, { ring: ringSel.value, groups: groups.value.split(",").map((x) => x.trim()).filter(Boolean) }); app.data.invalidate(); toast("Saved"); document.querySelectorAll?.("dialog.drawer").forEach((x) => { x.close?.(); x.remove?.(); }); app.refresh(); } catch (e) { toast(e.message, true); }
      }, { cls: "primary" }))) : d.groups.length ? card("Groups", { icon: "users" }, h("span", { class: "tags" }, d.groups.map((g) => h("span", { class: "gtag" }, g)))) : null,
    d.status === "active" && app.can("device.lock") ? h("div", { class: "row" }, h("a", { class: "btn", href: `#/support/${id}`, onclick: () => document.querySelectorAll?.("dialog.drawer").forEach((x) => { x.close?.(); x.remove?.(); }) }, icon("support"), "Remote support…")) : null);
}
