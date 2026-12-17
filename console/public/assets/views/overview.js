import { h, table, pill, stat, ts, plural, empty, card, metric, icon, pct, tag } from "../dom.js";
export const title = "Overview";
export const subtitle = "Fleet posture, policy state and recent administrative activity.";
export const CONTROLS = [["firewalls", "Firewalls"], ["secure_configuration", "Secure configuration"], ["user_access_control", "User access control"],
  ["malware_protection", "Malware protection"], ["security_update_management", "Security update management"]];

export async function view(app) {
  const [devs, rep, events, pols] = await Promise.all([
    app.can("devices.read") ? app.data.devices() : [], app.can("compliance.read") ? app.data.compliance() : null,
    app.can("audit.read") ? app.data.audit() : [], app.can("policy.read") ? app.data.policies().catch(() => []) : []]);
  const live = devs.filter((d) => d.status === "active");
  const s = rep?.summary;
  const okPct = s && s.devices ? (100 * s.compliant) / s.devices : 0;
  const secPending = live.reduce((n, d) => n + (d.security_updates_pending || 0), 0);
  const secHosts = live.filter((d) => d.security_updates_pending).length;
  const latest = pols[0];
  app.actions(h("a", { class: "btn", href: "#/devices" }, icon("devices"), "All computers"), app.can("joincode.create") ? h("a", { class: "btn primary", href: "#/join" }, icon("plus"), "Add a computer") : null);

  const strip = h("div", { class: "metrics" },
    metric("Total fleet", live.length, { icon: "devices", note: `${plural(devs.length - live.length, "removed or left", "removed or left")} · ${s ? s.not_reporting : 0} not reporting` }),
    metric("Compliant posture", s ? Math.round(okPct) : "-", { icon: "compliance", unit: s ? "%" : null, pct: s ? okPct : null, bad: okPct < 100, kind: s && okPct < 100 ? "warn" : "ok",
      note: s ? `${s.compliant} of ${s.devices} meet every check` : "Your role cannot read compliance" }),
    metric("Pending security updates", secPending, { icon: "updates", kind: secPending ? "bad" : null, note: secPending ? `on ${plural(secHosts, "computer")}` : "Nothing waiting" }),
    metric("Active policy serial", latest ? latest.serial : "-", { icon: "policy", note: latest ? `Published ${new Date(latest.created_at).toLocaleDateString()} · ${latest.targets.join(", ") || "every computer"}` : "No policy published yet" }));

  // Cyber Essentials five controls across active, reporting computers
  const rdevs = (rep?.devices || []).filter((d) => d.status === "active");
  const matrix = rep ? h("div", { class: "ce-matrix" }, CONTROLS.map(([k, name], i) => {
    const pass = rdevs.filter((d) => d.controls[k] === "pass").length, fail = rdevs.filter((d) => d.controls[k] === "fail").length, none = rdevs.length - pass - fail;
    return h("div", { class: "ce-row" },
      h("span", { class: "ce-id" }, `C${i + 1}`), h("span", { class: "ce-n" }, name),
      h("div", { class: "stack", role: "img", "aria-label": `${pass} pass, ${fail} fail, ${none} no data` },
        h("i", { class: "ok", vars: { "--v": pct(pass, rdevs.length) } }), h("i", { class: "bad", vars: { "--v": pct(fail, rdevs.length) } }), h("i", { class: "none", vars: { "--v": pct(none, rdevs.length) } })),
      h("span", { class: "ce-c" }, h("b", {}, String(pass)), `/${rdevs.length}`),
      fail ? stat(`${fail} failing`, "bad") : rdevs.length && !none ? stat("Pass", "ok") : stat(rdevs.length ? `${none} no data` : "No data", ""));
  }), h("div", { class: "legend" }, h("span", { class: "k ok" }, "Pass"), h("span", { class: "k bad" }, "Fail"), h("span", { class: "k none" }, "No data"))) : empty("Your role cannot read compliance.");

  const rings = Object.keys(app.tenant.rings || {});
  const ringRows = rings.map((r) => ({ r, n: live.filter((d) => d.ring === r).length, delay: app.tenant.rings[r] }));
  const ringList = h("div", { class: "dist" }, ringRows.map(({ r, n, delay }) => h("div", { class: "dist-row" },
    h("span", { class: "dist-n" }, r), h("div", { class: "bar thin" }, h("i", { vars: { "--v": pct(n, live.length) } })),
    h("span", { class: "dist-c" }, String(n)), h("span", { class: "dist-d" }, delay ? `+${delay} h` : "immediate"))));

  const stream = h("ol", { class: "stream" }, events.slice(0, 8).map((e) => h("li", {}, h("span", { class: "stream-dot", "aria-hidden": "true" }),
    h("div", {}, h("div", { class: "stream-t" }, h("code", { class: "tag" }, e.action), h("span", { class: "muted" }, e.detail || "")), h("div", { class: "stream-m" }, ts(e.at), " · ", e.actor)))));

  const bad = rdevs.filter((d) => !d.compliant);
  return h("div", { class: "stack-y" }, strip,
    h("div", { class: "cols" },
      card("Cyber Essentials posture", { icon: "compliance", sub: "Five technical controls across computers that report.", actions: h("a", { class: "btn sm ghost", href: "#/compliance" }, "Evidence", icon("chevron")) }, matrix),
      h("div", { class: "stack-y" },
        card("Ring distribution", { icon: "layers", count: live.length, actions: h("a", { class: "btn sm ghost", href: "#/updates" }, "Rollout", icon("chevron")) }, rings.length ? ringList : empty("No rings.")),
        app.can("audit.read") ? card("Audit stream", { icon: "terminal", actions: h("a", { class: "btn sm ghost", href: "#/diagnostics" }, "Full log", icon("chevron")) }, events.length ? stream : empty("Nothing yet.")) : null)),
    card("Needs attention", { icon: "alert", count: bad.length, flush: !!bad.length },
      bad.length ? table([
        { head: "Computer", cell: (d) => h("a", { class: "host", href: `#/devices/${d.device_id}` }, d.hostname), sort: (d) => d.hostname },
        { head: "Reason", cell: (d) => !d.fresh ? stat("Not reporting", "warn") : d.failed_checks.length ? h("span", { class: "tags" }, d.failed_checks.map((c) => tag(c))) : d.security_updates_pending ? pill(`${plural(d.security_updates_pending, "security update")} waiting`, "bad") : pill("Waiting for a first report") },
        { head: "Last seen", cell: (d) => ts(d.last_seen), sort: (d) => d.last_seen || "" }], bad, { label: "Computers needing attention", limit: 15 })
        : empty(live.length ? "Every computer that reports is meeting the checks." : "No computers yet. Open Join / Leave to add the first one.")));
}
