import { h, field, table, pill, toast, banner, plural, bar } from "../dom.js";
import { api } from "../api.js";
export const title = "Updates";
const STATUS_LABEL = {
  active: ["Active", "ok"],
  promoted: ["Promoted", "ok"],
  waiting_delay: ["Waiting delay", "info"],
  waiting_canary: ["Waiting canary", "warn"],
  waiting_soak: ["Soaking canary", "info"],
  held_unhealthy: ["Held (canary failed)", "bad"],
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
  const ed = rows.map((r) => ({ name: h("input", { type: "text", value: r.name, "aria-label": "Ring name", pattern: "[a-z0-9][a-z0-9-]*" }), hours: h("input", { type: "number", min: 0, max: 720, value: r.hours, "aria-label": `Delay in hours for ${r.name}` }) }));
  const can = app.can("rings.set");
  const canPub = app.can("policy.publish");
  const newRing = h("input", { type: "text", "aria-label": "New ring name", placeholder: "new ring name", pattern: "[a-z0-9][a-z0-9-]*" });
  const gate = t.ring_gate || { enabled: false, min_pass_ratio: 0.9, min_soaked: 1 };
  const gateOn = h("input", { type: "checkbox", checked: !!gate.enabled, "aria-label": "Require canary health before promoting" });
  const gatePct = h("input", { type: "number", min: 0, max: 100, value: Math.round((gate.min_pass_ratio ?? 0.9) * 100), "aria-label": "Minimum healthy percentage" });
  const gateSoak = h("input", { type: "number", min: 1, max: 10000, value: gate.min_soaked ?? 1, "aria-label": "Minimum soaked canary computers" });
  const secTotal = devs.reduce((n, d) => n + (d.security_updates_pending || 0), 0);
  const actRollout = async (serial, action, msg) => {
    try { await api("POST", `/v1/policy/${serial}/rollout`, { action }); app.data.invalidate(); toast(msg); app.refresh(); }
    catch (e) { toast(e.message, true); }
  };

  return h("div", {}, h("div", { class: "tiles" }, h("div", { class: "tile" }, h("b", {}, String(devs.reduce((n, d) => n + (d.updates_pending || 0), 0))), h("span", {}, "Updates waiting")), h("div", { class: "tile" }, h("b", {}, String(secTotal)), h("span", {}, "Of them security"))),
    h("div", { class: "card" }, h("h2", {}, "Update rings"), h("p", { class: "muted" }, "A new policy reaches each ring after its delay, so a bad change shows up on a few computers first. The ring called standard is required."),
      h("div", { class: "tw" }, h("table", {}, h("thead", {}, h("tr", {}, ["Ring", "Delay (hours)", "Computers"].map((x) => h("th", { scope: "col" }, x)))),
        h("tbody", {}, rows.map((r, i) => h("tr", {}, h("td", {}, can ? ed[i].name : r.name), h("td", {}, can ? ed[i].hours : String(r.hours)), h("td", {}, String(r.n))))))),
      can ? h("div", { class: "row" }, newRing, h("button", { type: "button", onclick: async () => {
          const name = newRing.value.trim().toLowerCase();
          if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return toast("Ring names use lower-case letters, digits and dashes.", true);
          const rings = { ...t.rings, [name]: 24 };
          try { await api("PUT", "/v1/tenant/rings", { rings }); app.data.invalidate(); app.tenant.rings = rings; toast("Ring added (24 h delay)"); app.refresh(); } catch (e) { toast(e.message, true); }
        } }, "Add a ring"),
        h("button", { type: "button", class: "primary", onclick: async () => {
          const rings = {}; for (const e of ed) rings[e.name.value.trim()] = Number(e.hours.value);
          try { await api("PUT", "/v1/tenant/rings", { rings }); app.data.invalidate(); app.tenant.rings = rings; toast("Rings saved"); app.refresh(); } catch (e) { toast(e.message, true); }
        } }, "Save rings")) : h("p", { class: "hint" }, "Your role cannot change rings.")),
    h("div", { class: "card" }, h("h2", {}, "Health-gated automatic ring promotion"),
      h("p", { class: "muted" }, "Hold promotion to later rings until earlier canary rings apply the policy and pass security checks."),
      can ? h("div", { class: "row" },
        h("label", { class: "check" }, gateOn, " Require canary health"),
        field("Min healthy (%)", gatePct),
        field("Min soaked computers", gateSoak),
        h("button", { type: "button", onclick: async () => {
          try {
            await api("PUT", "/v1/tenant/rings", { gate: { enabled: gateOn.checked, min_pass_ratio: Number(gatePct.value) / 100, min_soaked: Number(gateSoak.value) } });
            app.data.invalidate(); toast("Health gate saved"); app.refresh();
          } catch (e) { toast(e.message, true); }
        } }, "Save health gate"))
        : h("p", {}, pill(gate.enabled ? `Enabled (${Math.round((gate.min_pass_ratio ?? 0.9) * 100)}% healthy, min ${gate.min_soaked ?? 1} soaked)` : "Off (time delay only)", gate.enabled ? "ok" : "info"))),
    latestRollout ? h("div", { class: "card" }, h("h2", {}, `Latest policy rollout (serial ${latestRollout.serial})`),
      table([
        { head: "Ring", cell: (x) => x.ring },
        { head: "Delay", cell: (x) => `${x.delay_hours} h`, num: true },
        { head: "Targeted", cell: (x) => x.targeted_devices, num: true },
        { head: "On serial", cell: (x) => x.on_serial, num: true },
        { head: "Healthy", cell: (x) => x.healthy, num: true },
        { head: "Failing", cell: (x) => x.failing ? pill(String(x.failing), "bad") : "0", num: true },
        { head: "Rollout", cell: (x) => { const [txt, k] = STATUS_LABEL[x.status] || [x.status, ""]; return pill(txt, k); } }],
        latestRollout.rings, { label: "Policy rollout by ring", empty: "No rings." }),
      canPub ? h("div", { class: "row" },
        latestRollout.rollout_state !== "paused" ? h("button", { type: "button", onclick: () => actRollout(latestRollout.serial, "pause", "Rollout paused") }, "Pause rollout") : null,
        latestRollout.rollout_state !== "auto" ? h("button", { type: "button", onclick: () => actRollout(latestRollout.serial, "resume", "Automatic rollout resumed") }, "Resume automatic") : null,
        latestRollout.rollout_state !== "promoted" ? h("button", { type: "button", class: "primary", onclick: () => actRollout(latestRollout.serial, "promote_now", "Promoted to all rings") }, "Promote all rings now") : null) : null) : null,
    h("div", { class: "card" }, h("h2", {}, "Computers with updates waiting"),
      table([{ head: "Computer", cell: (d) => h("a", { href: `#/devices/${d.id}` }, d.hostname), sort: (d) => d.hostname }, { head: "Ring", cell: (d) => d.ring, sort: (d) => d.ring },
        { head: "Waiting", cell: (d) => d.updates_pending, num: true, sort: (d) => d.updates_pending }, { head: "Security", cell: (d) => d.security_updates_pending ? pill(String(d.security_updates_pending), "bad") : "0", num: true, sort: (d) => d.security_updates_pending },
        { head: "Policy serial", cell: (d) => d.policy_serial ?? "-", num: true }], devs.filter((d) => d.updates_pending), { label: "Pending updates", empty: "Nothing waiting on any computer that has reported." })));
}
