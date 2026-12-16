import { h, table, pill, when, toast, bar, download, banner, field, clear, confirmTyped } from "../dom.js";
import { api } from "../api.js";
export const title = "Compliance";
const THEMES = { firewalls: "Firewalls", secure_configuration: "Secure configuration", user_access_control: "User access control", malware_protection: "Malware protection", security_update_management: "Security updates" };
const v = (x) => pill(x === "pass" ? "Pass" : x === "fail" ? "Fail" : "No data", x === "pass" ? "ok" : x === "fail" ? "bad" : "");

export async function view(app) {
  const [r, archives] = await Promise.all([app.data.compliance(), app.data.archives().catch(() => [])]);
  const live = r.devices.filter((d) => d.status === "active");
  const only = h("select", { "aria-label": "Show" }, [["all", "All computers"], ["bad", "Not meeting the checks"]].map(([a, b]) => h("option", { value: a }, b)));
  const list = h("div", {});
  const draw = () => clear(list, table([
    { head: "Computer", cell: (d) => h("a", { href: `#/devices/${d.device_id}` }, d.hostname), sort: (d) => d.hostname },
    ...Object.entries(THEMES).map(([k, name]) => ({ head: name, cell: (d) => v(d.controls[k]) })),
    { head: "Updates", cell: (d) => d.security_updates_pending == null ? "-" : d.security_updates_pending ? pill(`${d.security_updates_pending} security`, "bad") : pill("None waiting", "ok") },
    { head: "Result", cell: (d) => pill(d.compliant ? "Meets" : d.fresh ? "Does not meet" : "Not reporting", d.compliant ? "ok" : "bad"), sort: (d) => d.compliant }],
    live.filter((d) => only.value === "all" || !d.compliant), { label: "Compliance by computer", empty: "Nothing to show." }));
  only.addEventListener("change", draw); draw();
  const pct = r.summary.devices ? (100 * r.summary.compliant) / r.summary.devices : 0;
  const exp = async (fmt) => {
    try { const t = await api("GET", `/console/api/export?format=${fmt}`); download(`obuntu-compliance.${fmt}`, fmt === "csv" ? "text/csv" : "application/json", typeof t === "string" ? t : JSON.stringify(t, null, 2)); toast("Exported (recorded in the audit log)"); }
    catch (e) { toast(e.message, true); }
  };
  const labelIn = h("input", { type: "text", maxlength: 80, placeholder: "Q4 Cyber Essentials assessment", "aria-label": "Snapshot label" });
  const daysIn = h("input", { type: "number", min: 1, max: 2555, value: 365, "aria-label": "Retention in days" });
  const lockIn = h("input", { type: "checkbox", "aria-label": "Lock until retention ends" });
  const canArchive = app.can("compliance.archive");
  const archiveCard = h("div", { class: "card" }, h("h2", {}, "Signed evidence archive"),
    h("p", { class: "muted" }, "Store immutable point-in-time snapshots with SHA-256 digests and minisign signatures, retained until their expiry date."),
    canArchive ? h("div", { class: "row" }, field("Label", labelIn), field("Retain (days)", daysIn),
      h("label", { class: "check" }, lockIn, " Lock until expiry"),
      h("button", { type: "button", class: "primary", onclick: async () => {
        try {
          await api("POST", "/v1/compliance/archives", { label: labelIn.value.trim(), retention_days: Number(daysIn.value), locked: lockIn.checked });
          app.data.invalidate(); toast("Signed evidence archived"); app.refresh();
        } catch (e) { toast(e.message, true); }
      } }, "Archive snapshot")) : null,
    table([
      { head: "When", cell: (a) => when(a.created_at), sort: (a) => a.created_at },
      { head: "Label", cell: (a) => a.label || "-" },
      { head: "Meeting checks", cell: (a) => `${a.summary?.compliant ?? 0}/${a.summary?.devices ?? 0}`, num: true },
      { head: "SHA-256", cell: (a) => h("code", {}, String(a.sha256).slice(0, 16)) },
      { head: "Signature", cell: (a) => pill(a.signed ? "Signed" : "Unsigned (BYO)", a.signed ? "ok" : "warn") },
      { head: "Retain until", cell: (a) => h("span", {}, new Date(a.retain_until).toLocaleDateString(), a.locked ? " " : "", a.locked ? pill("Locked", "info") : null) },
      { head: "", cell: (a) => h("div", { class: "row" },
        h("button", { type: "button", onclick: async () => {
          try { const t = await api("GET", `/v1/compliance/archives/${a.id}?part=report`); download(`obuntu-evidence-${a.id}.json`, "application/json", typeof t === "string" ? t : JSON.stringify(t)); } catch (e) { toast(e.message, true); }
        } }, "JSON"),
        a.signed ? h("button", { type: "button", onclick: async () => {
          try { const s = await api("GET", `/v1/compliance/archives/${a.id}?part=signature`); download(`obuntu-evidence-${a.id}.json.minisig`, "text/plain", String(s)); } catch (e) { toast(e.message, true); }
        } }, ".minisig") : null,
        canArchive && !a.locked ? h("button", { type: "button", class: "danger", onclick: async () => {
          if (!(await confirmTyped({ title: "Delete this archived snapshot?", body: h("p", {}, a.label || a.id), word: "", action: "Delete" }))) return;
          try { await api("DELETE", `/v1/compliance/archives/${a.id}`); app.data.invalidate(); toast("Archive deleted"); app.refresh(); } catch (e) { toast(e.message, true); }
        } }, "Delete") : null) }], archives, { label: "Evidence archives", empty: "No archived snapshots yet." }));
  return h("div", {}, banner(r.note, "ok"),
    h("div", { class: "tiles" }, h("div", { class: "tile" }, h("b", {}, `${r.summary.compliant}/${r.summary.devices}`), h("span", {}, "Computers meeting every check"), bar(pct, pct < 100)),
      h("div", { class: "tile" }, h("b", {}, String(r.summary.not_reporting)), h("span", {}, `Not reporting for ${r.stale_after_hours} h`)), h("div", { class: "tile" }, h("b", {}, String(r.summary.revoked)), h("span", {}, "Removed"))),
    h("div", { class: "row" }, h("button", { type: "button", onclick: () => exp("csv") }, "Export CSV"), h("button", { type: "button", onclick: () => exp("json") }, "Export JSON"), h("span", { class: "hint" }, `Generated ${when(r.generated)}. Evidence input for an assessor, not a certificate.`)),
    field("Show", only), list, archiveCard);
}
