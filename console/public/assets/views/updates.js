import { h, field, table, pill, stat, toast, plural, card, metric, toggle, btn, pct, tag, empty } from "../dom.js";
import { api } from "../api.js";
export const title = "Updates";
export const subtitle = "Staged policy rollout across rings, with an optional canary health gate.";
const STATUS_LABEL = {
  active: ["Active", "ok"],
  promoted: ["Promoted", "ok"],
  waiting_delay: ["Waiting delay", "info"],
  waiting_canary: ["Waiting canary", "warn"],
  waiting_soak: ["Soaking canary", "info"],
  held_unhealthy: ["Held: canary failed", "bad"],
  paused: ["Paused", "warn"],
};

export async function view(app) {
  const [t, allDevs, pols] = await Promise.all([
    app.data.tenant(),
    app.data.devices(),
    app.can("policy.read") ? app.data.policies().catch(() => []) : [],
  ]);
  const devs = allDevs.filter((d) => d.status === "active");
  const latestRollout = pols.length ? await app.data.rollout(pols[0].serial).catch(() => null) : null;
  const rows = Object.entries(t.rings).map(([name, hours]) => ({ name, hours, n: devs.filter((d) => d.ring === name).length }));
  const ed = rows.map((r) => ({ name: h("input", { type: "text", value: r.name, "aria-label": "Ring name", pattern: "[a-z0-9][a-z0-9-]*" }), hours: h("input", { type: "number", class: "num-in", min: 0, max: 720, value: r.hours, "aria-label": `Delay in hours for ${r.name}` }) }));
  const can = app.can("rings.set");
  const canPub = app.can("policy.publish");
  const newRing = h("input", { type: "text", "aria-label": "New ring name", placeholder: "new ring name", pattern: "[a-z0-9][a-z0-9-]*" });
  const gate = t.ring_gate || { enabled: false, min_pass_ratio: 0.9, min_soaked: 1 };
  const gateOn = h("input", { type: "checkbox", checked: !!gate.enabled, "aria-label": "Require canary health before promoting" });
  const gatePct = h("input", { type: "number", min: 0, max: 100, value: Math.round((gate.min_pass_ratio ?? 0.9) * 100), "aria-label": "Minimum healthy percentage" });
  const gateSoak = h("input", { type: "number", min: 1, max: 10000, value: gate.min_soaked ?? 1, "aria-label": "Minimum soaked canary computers" });
  const waiting = devs.reduce((n, d) => n + (d.updates_pending || 0), 0);
  const secTotal = devs.reduce((n, d) => n + (d.security_updates_pending || 0), 0);
  const actRollout = async (serial, action, msg) => {
    try { await api("POST", `/v1/policy/${serial}/rollout`, { action }); app.data.invalidate(); toast(msg); app.refresh(); }
    catch (e) { toast(e.message, true); }
  };
  const lr = latestRollout;
  if (lr && canPub) app.actions(
    lr.rollout_state !== "paused" ? btn("Pause", () => actRollout(lr.serial, "pause", "Rollout paused"), { icon: "pause" }) : null,
    lr.rollout_state !== "auto" ? btn("Resume", () => actRollout(lr.serial, "resume", "Automatic rollout resumed"), { icon: "play" }) : null,
    lr.rollout_state !== "promoted" ? btn("Promote now", () => actRollout(lr.serial, "promote_now", "Promoted to all rings"), { cls: "primary", icon: "promote" }) : null);

  // pipeline: rollout state per ring when there is a policy, else the configured rings
  const stages = lr ? lr.rings : rows.map((r) => ({ ring: r.name, delay_hours: r.hours, targeted_devices: r.n, on_serial: null, healthy: null, failing: 0, status: null }));
  const pipeline = h("ol", { class: "pipe" }, stages.map((x, i) => {
    const [txt, k] = x.status ? STATUS_LABEL[x.status] || [x.status, ""] : ["Configured", ""];
    const done = x.on_serial != null ? pct(x.on_serial, x.targeted_devices) : 0;
    return h("li", { class: "stage" + (k ? " " + k : "") },
      h("div", { class: "stage-h" }, h("span", { class: "stage-i" }, String(i + 1).padStart(2, "0")), h("b", {}, x.ring), stat(txt, k)),
      h("div", { class: "stage-m" }, h("span", {}, x.delay_hours ? `+${x.delay_hours} h` : "immediate"), h("span", {}, plural(x.targeted_devices, "computer"))),
      x.on_serial != null ? h("div", {}, h("div", { class: "bar thin" + (x.failing ? " bad" : "") }, h("i", { vars: { "--v": done } })),
        h("div", { class: "stage-m" }, h("span", { class: "mono" }, `${x.on_serial}/${x.targeted_devices} on serial`), h("span", { class: "mono" }, `${x.healthy} ok${x.failing ? ` · ${x.failing} failing` : ""}`))) : null);
  }));

  return h("div", { class: "stack-y" },
    h("div", { class: "metrics" },
      metric("Updates waiting", waiting, { icon: "updates", note: `across ${plural(devs.filter((d) => d.updates_pending).length, "computer")}` }),
      metric("Security updates", secTotal, { icon: "alert", kind: secTotal ? "bad" : "ok", note: secTotal ? "Install soon" : "Nothing waiting" }),
      metric("Latest serial", lr ? lr.serial : "-", { icon: "policy", note: lr ? `rollout ${lr.rollout_state}` : "No policy published" }),
      metric("Health gate", gate.enabled ? `${Math.round((gate.min_pass_ratio ?? 0.9) * 100)}` : "Off", { icon: "compliance", unit: gate.enabled ? "%" : null, note: gate.enabled ? `min ${gate.min_soaked ?? 1} soaked canary` : "Time delay only" })),
    card(lr ? "Staged rollout" : "Rings", { icon: "layers", sub: lr ? h("span", {}, "Policy ", tag(`serial ${lr.serial}`), ` moving canary → pilot → standard. State: ${lr.rollout_state}.`) : "A new policy reaches each ring after its delay, so a bad change shows up on a few computers first." },
      stages.length ? pipeline : empty("No rings.")),
    h("div", { class: "cols" },
      card("Update rings", { icon: "layers", flush: true, sub: "The ring called standard is required." },
        h("div", { class: "tw" }, h("table", { "aria-label": "Update rings" }, h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Ring"), h("th", { scope: "col" }, "Delay (hours)"), h("th", { scope: "col", class: "num" }, "Computers"))),
          h("tbody", {}, rows.map((r, i) => h("tr", {}, h("td", {}, can ? ed[i].name : h("span", { class: "ring r-" + r.name }, r.name)), h("td", {}, can ? ed[i].hours : h("span", { class: "mono" }, String(r.hours))), h("td", { class: "num" }, String(r.n))))))),
        can ? h("div", { class: "toolbar inset" }, newRing, btn("Add ring", async () => {
          const name = newRing.value.trim().toLowerCase();
          if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return toast("Ring names use lower-case letters, digits and dashes.", true);
          const rings = { ...t.rings, [name]: 24 };
          try { await api("PUT", "/v1/tenant/rings", { rings }); app.data.invalidate(); app.tenant.rings = rings; toast("Ring added (24 h delay)"); app.refresh(); } catch (e) { toast(e.message, true); }
        }, { icon: "plus" }), h("span", { class: "spacer" }), btn("Save rings", async () => {
          const rings = {}; for (const e of ed) rings[e.name.value.trim()] = Number(e.hours.value);
          try { await api("PUT", "/v1/tenant/rings", { rings }); app.data.invalidate(); app.tenant.rings = rings; toast("Rings saved"); app.refresh(); } catch (e) { toast(e.message, true); }
        }, { cls: "primary" })) : h("p", { class: "hint pad" }, "Your role cannot change rings.")),
      card("Canary health gate", { icon: "compliance", sub: "Hold later rings until earlier rings apply the policy and pass security checks." },
        can ? h("div", { class: "stack-y" }, toggle(gateOn, "Require canary health before promoting"),
          h("div", { class: "form-row" }, field("Min healthy (%)", gatePct), field("Min soaked computers", gateSoak)),
          h("div", { class: "row end" }, btn("Save health gate", async () => {
            try {
              await api("PUT", "/v1/tenant/rings", { gate: { enabled: gateOn.checked, min_pass_ratio: Number(gatePct.value) / 100, min_soaked: Number(gateSoak.value) } });
              app.data.invalidate(); toast("Health gate saved"); app.refresh();
            } catch (e) { toast(e.message, true); }
          })))
          : h("p", {}, stat(gate.enabled ? `Enabled: ${Math.round((gate.min_pass_ratio ?? 0.9) * 100)}% healthy, min ${gate.min_soaked ?? 1} soaked` : "Off: time delay only", gate.enabled ? "ok" : "info")))),
    lr ? card("Rollout by ring", { icon: "layers", flush: true },
      table([
        { head: "Ring", cell: (x) => h("span", { class: "ring r-" + x.ring }, x.ring) },
        { head: "Delay", cell: (x) => `${x.delay_hours} h`, num: true },
        { head: "Targeted", cell: (x) => x.targeted_devices, num: true },
        { head: "On serial", cell: (x) => x.on_serial, num: true },
        { head: "Healthy", cell: (x) => x.healthy, num: true },
        { head: "Failing", cell: (x) => x.failing ? pill(String(x.failing), "bad") : "0", num: true },
        { head: "Rollout", cell: (x) => { const [txt, k] = STATUS_LABEL[x.status] || [x.status, ""]; return stat(txt, k); } }],
      lr.rings, { label: "Policy rollout by ring", empty: "No rings." })) : null,
    card("Computers with updates waiting", { icon: "devices", flush: true },
      table([{ head: "Computer", cell: (d) => h("a", { class: "host", href: `#/devices/${d.id}` }, d.hostname), sort: (d) => d.hostname }, { head: "Ring", cell: (d) => h("span", { class: "ring r-" + d.ring }, d.ring), sort: (d) => d.ring },
        { head: "Waiting", cell: (d) => d.updates_pending, num: true, sort: (d) => d.updates_pending }, { head: "Security", cell: (d) => d.security_updates_pending ? pill(String(d.security_updates_pending), "bad") : "0", num: true, sort: (d) => d.security_updates_pending },
        { head: "Policy serial", cell: (d) => d.policy_serial ?? "-", num: true }], devs.filter((d) => d.updates_pending), { label: "Pending updates", empty: "Nothing waiting on any computer that has reported." })));
}
