import { h, table, pill, stat, ts, toast, download, field, clear, confirmTyped, card, metric, seg, toggle, btn, tag, pct, icon } from "../dom.js";
import { api } from "../api.js";
export const title = "Compliance";
export const subtitle = "Cyber Essentials Plus control posture and signed, retention-locked evidence for assessors.";
const THEMES = { firewalls: "Firewalls", secure_configuration: "Secure configuration", user_access_control: "User access control", malware_protection: "Malware protection", security_update_management: "Security updates" };
const v = (x) => stat(x === "pass" ? "Pass" : x === "fail" ? "Fail" : "No data", x === "pass" ? "ok" : x === "fail" ? "bad" : "");

export async function view(app) {
  const [r, archives] = await Promise.all([app.data.compliance(), app.data.archives().catch(() => [])]);
  const live = r.devices.filter((d) => d.status === "active");
  let only = "all";
  const list = h("div", {});
  const draw = () => clear(list, table([
    { head: "Computer", cell: (d) => h("a", { class: "host", href: `#/devices/${d.device_id}` }, d.hostname), sort: (d) => d.hostname },
    ...Object.entries(THEMES).map(([k, name]) => ({ head: name, cell: (d) => v(d.controls[k]) })),
    { head: "Updates", cell: (d) => d.security_updates_pending == null ? "-" : d.security_updates_pending ? pill(`${d.security_updates_pending} security`, "bad") : pill("None waiting", "ok") },
    { head: "Result", cell: (d) => stat(d.compliant ? "Meets" : d.fresh ? "Does not meet" : "Not reporting", d.compliant ? "ok" : d.fresh ? "bad" : "warn"), sort: (d) => d.compliant }],
  live.filter((d) => only === "all" || !d.compliant), { label: "Compliance by computer", empty: "Every computer meets the checks." }));
  draw();
  const okPct = r.summary.devices ? (100 * r.summary.compliant) / r.summary.devices : 0;
  const exp = async (fmt) => {
    try { const t = await api("GET", `/console/api/export?format=${fmt}`); download(`obuntu-compliance.${fmt}`, fmt === "csv" ? "text/csv" : "application/json", typeof t === "string" ? t : JSON.stringify(t, null, 2)); toast("Exported (recorded in the audit log)"); }
    catch (e) { toast(e.message, true); }
  };
  app.actions(btn("Export CSV", () => exp("csv"), { icon: "download" }), btn("Export JSON", () => exp("json"), { icon: "download" }));

  const controls = h("div", { class: "ce-grid" }, Object.entries(THEMES).map(([k, name], i) => {
    const pass = live.filter((d) => d.controls[k] === "pass").length, fail = live.filter((d) => d.controls[k] === "fail").length;
    return h("div", { class: "ce-cell" + (fail ? " bad" : "") }, h("div", { class: "ce-top" }, h("span", { class: "ce-id" }, `C${i + 1}`), fail ? stat(`${fail} failing`, "bad") : stat(live.length ? "Pass" : "No data", live.length ? "ok" : "")),
      h("b", {}, name), h("div", { class: "ce-v" }, h("span", { class: "mono" }, `${pct(pass, live.length)}%`), h("span", { class: "sub" }, `${pass}/${live.length} pass`)),
      h("div", { class: "bar thin" + (fail ? " bad" : "") }, h("i", { vars: { "--v": pct(pass, live.length) } })));
  }));

  const labelIn = h("input", { type: "text", maxlength: 80, placeholder: "Q4 Cyber Essentials assessment", "aria-label": "Snapshot label" });
  const daysIn = h("input", { type: "number", min: 1, max: 2555, value: 365, "aria-label": "Retention in days" });
  const lockIn = h("input", { type: "checkbox", "aria-label": "Lock until retention ends" });
  const canArchive = app.can("compliance.archive");
  const archiveCard = card("Evidence vault", { icon: "archive", count: archives.length, flush: true, sub: "Immutable point-in-time snapshots with SHA-256 digests and minisign signatures, retained until their expiry date." },
    canArchive ? h("div", { class: "toolbar inset" }, field("Label", labelIn), field("Retain (days)", daysIn), toggle(lockIn, "Lock until expiry", "Write-once: no deletion before the date"),
      h("span", { class: "spacer" }), btn("Archive snapshot", async () => {
        try {
          await api("POST", "/v1/compliance/archives", { label: labelIn.value.trim(), retention_days: Number(daysIn.value), locked: lockIn.checked });
          app.data.invalidate(); toast("Signed evidence archived"); app.refresh();
        } catch (e) { toast(e.message, true); }
      }, { cls: "primary", icon: "archive" })) : null,
    table([
      { head: "Captured", cell: (a) => ts(a.created_at), sort: (a) => a.created_at },
      { head: "Label", cell: (a) => a.label || h("span", { class: "sub" }, "Unlabelled") },
      { head: "Meeting checks", cell: (a) => h("span", { class: "mono" }, `${a.summary?.compliant ?? 0}/${a.summary?.devices ?? 0}`), num: true },
      { head: "SHA-256", cell: (a) => h("span", { class: "sha" }, icon("compliance"), tag(String(a.sha256).slice(0, 16), String(a.sha256))) },
      { head: "Signature", cell: (a) => stat(a.signed ? "Signed" : "Unsigned (BYO)", a.signed ? "ok" : "warn") },
      { head: "Retain until", cell: (a) => h("span", { class: "row tight" }, h("span", { class: "mono" }, new Date(a.retain_until).toLocaleDateString()), a.locked ? pill("Locked", "info") : null) },
      { head: "", cls: "act", cell: (a) => h("div", { class: "row tight" },
        btn("JSON", async () => {
          try { const t = await api("GET", `/v1/compliance/archives/${a.id}?part=report`); download(`obuntu-evidence-${a.id}.json`, "application/json", typeof t === "string" ? t : JSON.stringify(t)); } catch (e) { toast(e.message, true); }
        }, { cls: "sm ghost", icon: "download" }),
        a.signed ? btn(".minisig", async () => {
          try { const s = await api("GET", `/v1/compliance/archives/${a.id}?part=signature`); download(`obuntu-evidence-${a.id}.json.minisig`, "text/plain", String(s)); } catch (e) { toast(e.message, true); }
        }, { cls: "sm ghost", icon: "sign" }) : null,
        canArchive && !a.locked ? btn("Delete", async () => {
          if (!(await confirmTyped({ title: "Delete this archived snapshot?", body: h("p", {}, a.label || a.id), word: "", action: "Delete" }))) return;
          try { await api("DELETE", `/v1/compliance/archives/${a.id}`); app.data.invalidate(); toast("Archive deleted"); app.refresh(); } catch (e) { toast(e.message, true); }
        }, { cls: "sm danger" }) : null) }], archives, { label: "Evidence archives", empty: "No archived snapshots yet." }));

  return h("div", { class: "stack-y" },
    h("div", { class: "metrics" },
      metric("Meeting every check", `${r.summary.compliant}/${r.summary.devices}`, { icon: "compliance", pct: okPct, bad: okPct < 100, kind: okPct < 100 ? "warn" : "ok", note: `${Math.round(okPct)}% of computers` }),
      metric("Not reporting", r.summary.not_reporting, { icon: "alert", kind: r.summary.not_reporting ? "warn" : null, note: `silent for ${r.stale_after_hours} h or more` }),
      metric("Removed", r.summary.revoked, { icon: "devices", note: "excluded from scope" }),
      metric("Evidence snapshots", archives.length, { icon: "archive", note: archives[0] ? `latest ${new Date(archives[0].created_at).toLocaleDateString()}` : "none yet" })),
    card("Five technical controls", { icon: "compliance", sub: r.note }, controls),
    card("Compliance by computer", { icon: "devices", flush: true, sub: h("span", {}, `Generated ${new Date(r.generated).toLocaleString()}. Evidence input for an assessor, not a certificate.`),
      actions: seg([["all", "All computers"], ["bad", "Not meeting"]], "all", (x) => { only = x; draw(); }, "Show") }, list),
    archiveCard);
}
