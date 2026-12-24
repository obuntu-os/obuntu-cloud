import { h, field, table, toast, plural, toggle, btn } from "../dom.js";
import { api } from "../api.js";
import { act, ask, input } from "./deploy-ui.js";
import { noneYet } from "./devices.js";
export const title = "Updates";
const STATUS = { active: ["ok", "Has it"], promoted: ["ok", "Has it"], waiting_delay: ["", "Waiting for its turn"], waiting_canary: ["", "Waiting for the wave before it"], waiting_soak: ["busy", "Being tried"], held_unhealthy: ["bad", "Held back: the wave before it has problems"], paused: ["", "Paused"] };
const after = (n) => !n ? "right away" : n % 24 ? `${n} hours later` : plural(n / 24, "day") + " later";

export async function view(app) {
  const [t, all, pols] = await Promise.all([app.data.tenant(), app.data.devices(), app.can("policy.read") ? app.data.policies().catch(() => []) : []]);
  const devs = all.filter((d) => d.status === "active");
  if (!devs.length) return noneYet(app, "Here you decide which computers get changes first, and see which ones have updates waiting.");
  const ro = pols.length ? await app.data.rollout(pols[0].serial).catch(() => null) : null;
  const wait = devs.filter((d) => d.updates_pending), sec = devs.filter((d) => d.security_updates_pending).length, can = app.can("rings.set");
  app.head({ sub: sec ? `${plural(sec, "computer")} waiting for security updates.` : wait.length ? "No security updates are waiting." : "Every computer that has reported is up to date." });
  const roll = async (action, msg) => { await api("POST", `/v1/policy/${ro.serial}/rollout`, { action }); app.data.invalidate(); toast(msg); app.refresh(); };
  const save = async (rings) => { await api("PUT", "/v1/tenant/rings", { rings }); app.data.invalidate(); app.tenant.rings = rings; app.refresh(); };
  const waves = Object.entries(t.rings).sort((a, b) => a[1] - b[1]);
  const wave = (name, hours) => { const n = input({ value: name || "", required: true, placeholder: "early", disabled: name === "standard" }), d = input({ type: "number", min: 0, max: 720, value: String(hours ?? 24), required: true });
    ask({ title: name ? `Wave ${name}` : "New wave", fields: [field("Name", n, name === "standard" ? "This one is always there: computers start in it." : null), field("Hours after publishing", d)], onok: () => { const r = { ...t.rings }; if (name) delete r[name]; r[n.value.trim().toLowerCase()] = Number(d.value); return save(r); } }); };
  const g = t.ring_gate || {}, on = h("input", { type: "checkbox", checked: !!g.enabled, disabled: !can }), pc = input({ type: "number", min: 0, max: 100, value: String(Math.round((g.min_pass_ratio ?? 0.9) * 100)), disabled: !can }), soak = input({ type: "number", min: 1, max: 10000, value: String(g.min_soaked ?? 1), disabled: !can });
  return h("div", { class: "stack-y wide" },
    wait.length ? h("section", {}, h("h2", { class: "sec-h" }, "Updates waiting"), table([{ head: "Computer", cell: (d) => h("a", { class: "host", href: `#/devices/${d.id}` }, d.hostname), sort: (d) => d.hostname }, { head: "Waiting", cell: (d) => d.updates_pending, num: true, sort: (d) => d.updates_pending }, { head: "For security", cell: (d) => d.security_updates_pending || 0, num: true, sort: (d) => d.security_updates_pending || 0 }], wait, { label: "Computers with updates waiting" })) : null,
    ro ? h("section", {}, h("div", { class: "row" }, h("h2", { class: "sec-h" }, `Rules version ${ro.serial}, on its way`), h("span", { class: "spacer" }), app.can("policy.publish") ? [ro.rollout_state !== "paused" ? act("Pause", () => roll("pause", "Paused"), { cls: "sm" }) : act("Continue", () => roll("resume", "Continuing"), { cls: "sm" }), ro.rollout_state !== "promoted" ? act("Give it to everyone now", () => roll("promote_now", "Every computer gets it now"), { cls: "sm" }) : null] : null),
      h("ul", { class: "rows" }, ro.rings.map((x) => h("li", {}, h("div", { class: "rowlink still" }, h("span", { class: "row-main" }, h("b", {}, x.ring), h("span", { class: "sub" }, `${x.on_serial} of ${plural(x.targeted_devices, "computer")} on this version${x.failing ? `, ${x.failing} with problems` : ""}`)), h("span", { class: "state " + (STATUS[x.status] || [""])[0] }, (STATUS[x.status] || ["", x.status])[1])))))) : null,
    h("section", {}, h("h2", { class: "sec-h" }, "Waves"), h("p", { class: "muted" }, "New rules reach one wave after another, so a mistake shows on a few computers first. Choose a computer's wave on its own page."),
      h("ul", { class: "rows" }, waves.map(([n, hrs]) => h("li", {}, h("div", { class: "rowlink still" }, h("span", { class: "row-main" }, h("b", {}, n), h("span", { class: "sub" }, `${plural(devs.filter((d) => d.ring === n).length, "computer")}, ${after(hrs)}`)), can ? act("Change", () => wave(n, hrs), { cls: "sm" }) : null, can && n !== "standard" && !all.some((d) => d.ring === n) ? act("Remove", () => { const r = { ...t.rings }; delete r[n]; return save(r); }, { cls: "sm ghost" }) : null)))),
      can ? h("div", { class: "row" }, btn("Add a wave", () => wave(), { icon: "plus" })) : null),
    h("section", { class: "form" }, h("h2", { class: "sec-h" }, "Safety check between waves"), toggle(on, "Wait until the wave before it is healthy", "If security checks start failing after a change, later waves don't get it."),
      h("div", { class: "form-grid" }, field("Healthy enough, in %", pc), field("Computers that must have tried it", soak)), can ? h("div", { class: "row" }, act("Save", async () => { await api("PUT", "/v1/tenant/rings", { gate: { enabled: on.checked, min_pass_ratio: Number(pc.value) / 100, min_soaked: Number(soak.value) } }); app.data.invalidate(); toast("Saved"); }, { cls: "primary" })) : null));
}
