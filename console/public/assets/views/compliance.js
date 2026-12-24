import { h, table, ts, toast, download, field, clear, plural, seg, toggle, btn, tag } from "../dom.js";
import { api } from "../api.js";
import { act, ask, input } from "./deploy-ui.js";
import { noneYet, checkName } from "./devices.js";
export const title = "Security report";
export const CONTROLS = { firewalls: "Firewall", secure_configuration: "Safe settings", user_access_control: "Who has access", malware_protection: "Malware protection", security_update_management: "Security updates" };
const v = (x) => h("span", { class: "state " + (x === "pass" ? "ok" : x === "fail" ? "bad" : "") }, x === "pass" ? "Good" : x === "fail" ? "Not good" : "No report");

export async function view(app) {
  const [r, arcs] = await Promise.all([app.data.compliance(), app.data.archives().catch(() => [])]);
  const live = r.devices.filter((d) => d.status === "active");
  if (!live.length && !arcs.length) return noneYet(app, "Once a computer has joined, this shows how it does on the five parts of Cyber Essentials, and you can save signed proof for an assessor.");
  const okN = r.summary.compliant, n = r.summary.devices;
  app.head({ title: okN === n ? "Every computer meets the checks" : `${n - okN} of ${plural(n, "computer")} ${n - okN === 1 ? "does" : "do"} not meet the checks`, sub: "The five parts of Cyber Essentials. This helps an assessor; it is not a certificate." });
  const exp = async (fmt) => { const t = await api("GET", `/console/api/export?format=${fmt}`); download(`obuntu-security-report.${fmt}`, fmt === "csv" ? "text/csv" : "application/json", typeof t === "string" ? t : JSON.stringify(t, null, 2)); toast("Downloaded. This is noted in the activity log."); };
  app.actions(act("Download CSV", () => exp("csv"), { cls: "ghost" }), act("Download JSON", () => exp("json"), { cls: "ghost" }));
  const list = h("div", {}); let only = okN === n ? "all" : "bad";
  const draw = () => clear(list, table([{ head: "Computer", cell: (d) => h("div", {}, h("a", { class: "host", href: `#/devices/${d.device_id}` }, d.hostname), h("div", { class: "sub" }, !d.fresh ? "Not reporting" : d.failed_checks.map(checkName).join(". "))), sort: (d) => d.hostname },
    ...Object.entries(CONTROLS).map(([k, name]) => ({ head: name, cell: (d) => v(d.controls[k]), sort: (d) => d.controls[k] || "" }))], live.filter((d) => only === "all" || !d.compliant), { label: "Computers and the five parts", empty: "Every computer meets the checks." }));
  draw();
  const canArc = app.can("compliance.archive");
  const save = () => { const l = input({ maxlength: 80, placeholder: "Assessment, spring 2027" }), days = input({ type: "number", min: 1, max: 2555, value: "365" }), lock = h("input", { type: "checkbox" });
    ask({ title: "Save proof of today", text: "Keeps this report as it is now, signed, so nobody can change it later.", fields: [field("Name", l), field("Keep for this many days", days), toggle(lock, "Can't be deleted before then")], onok: async () => { await api("POST", "/v1/compliance/archives", { label: l.value.trim(), retention_days: Number(days.value), locked: lock.checked }); app.data.invalidate(); toast("Saved and signed"); app.refresh(); } }); };
  return h("div", { class: "stack-y" },
    h("section", {}, h("ul", { class: "rows" }, Object.entries(CONTROLS).map(([k, name]) => { const bad = live.filter((d) => d.controls[k] === "fail"), good = live.filter((d) => d.controls[k] === "pass").length;
      return h("li", {}, h("div", { class: "rowlink still" }, h("span", { class: "state " + (bad.length ? "bad" : good ? "ok" : "") }), h("span", { class: "row-main" }, h("b", {}, name), h("span", { class: "sub" }, bad.length ? `Not good on ${bad.slice(0, 4).map((d) => d.hostname).join(", ")}${bad.length > 4 ? ` and ${bad.length - 4} more` : ""}` : good ? "Good everywhere" : "No report yet")), h("span", { class: "sub" }, `${good} of ${live.length}`))); }))),
    h("section", {}, h("div", { class: "row" }, h("h2", { class: "sec-h" }, "By computer"), h("span", { class: "spacer" }), seg([["bad", "Not meeting"], ["all", "All"]], only, (x) => { only = x; draw(); }, "Show")), list),
    h("section", {}, h("div", { class: "row" }, h("h2", { class: "sec-h" }, "Saved proof"), h("span", { class: "spacer" }), canArc ? btn("Save proof of today", save, {}) : null), arcs.length ? h("ul", { class: "rows" }, arcs.map((a) => h("li", {}, h("div", { class: "rowlink still" },
      h("span", { class: "row-main" }, h("b", {}, a.label || "Without a name"), h("span", { class: "sub" }, ts(a.created_at), ` · ${a.summary?.compliant ?? 0} of ${a.summary?.devices ?? 0} met the checks · kept until ${new Date(a.retain_until).toLocaleDateString()}${a.locked ? ", locked" : ""} · ${a.signed ? "signed" : "not signed yet"} `, tag(String(a.sha256).slice(0, 12), "SHA-256 " + a.sha256))),
      act("Download", async () => { const t = await api("GET", `/v1/compliance/archives/${a.id}?part=report`); download(`obuntu-proof-${a.id}.json`, "application/json", typeof t === "string" ? t : JSON.stringify(t)); if (a.signed) download(`obuntu-proof-${a.id}.json.minisig`, "text/plain", String(await api("GET", `/v1/compliance/archives/${a.id}?part=signature`))); }, { cls: "sm" }),
      canArc && !a.locked ? act("Delete", () => ask({ title: "Delete this proof?", text: a.label || "", ok: "Delete", danger: true, onok: async () => { await api("DELETE", `/v1/compliance/archives/${a.id}`); app.data.invalidate(); app.refresh(); } }), { cls: "sm ghost" }) : null)))) : h("p", { class: "muted" }, "Nothing saved yet.")));
}
