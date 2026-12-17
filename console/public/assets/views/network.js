import { h, table, stat, card, metric, icon } from "../dom.js";
import { sectionsCard } from "./policyview.js";
export const title = "Network & access";
export const subtitle = "Firewall, USB storage and work Wi-Fi from the policy every computer receives.";
const fw = (x) => stat(x === "pass" ? "Pass" : x === "fail" ? "Fail" : "No data", x === "pass" ? "ok" : x === "fail" ? "bad" : "");
export async function view(app) {
  const rep = app.can("compliance.read") ? await app.data.compliance() : null;
  const live = (rep?.devices || []).filter((d) => d.status === "active");
  const pass = live.filter((d) => d.controls.firewalls === "pass").length, fail = live.filter((d) => d.controls.firewalls === "fail").length;
  return h("div", { class: "stack-y" },
    rep ? h("div", { class: "metrics three" },
      metric("Firewall passing", pass, { icon: "compliance", kind: "ok", note: `of ${live.length} active computers` }),
      metric("Firewall failing", fail, { icon: "alert", kind: fail ? "bad" : null, note: fail ? "Review below" : "None" }),
      metric("No data", live.length - pass - fail, { icon: "network", note: "Not yet reported" })) : null,
    await sectionsCard(app, ["firewall", "usb", "wifi_8021x"]),
    rep ? card("Firewall check by computer", { icon: "compliance", count: live.length, flush: !!live.length },
      table([{ head: "Computer", cell: (d) => h("a", { class: "host", href: `#/devices/${d.device_id}` }, d.hostname), sort: (d) => d.hostname }, { head: "Firewall", cell: (d) => fw(d.controls.firewalls), sort: (d) => d.controls.firewalls }],
        live, { label: "Firewall by computer", empty: "No computers yet." })) : null,
    card("Reaching the organisation from outside", { icon: "network" }, h("p", {}, "Computers talk to this service over HTTPS, outbound only, so they work from any network. A self-hosted Obuntu Directory can be reached from outside through a Cloudflare Tunnel or Tailscale; see docs/OBUNTU-CLOUD.md."),
      h("div", { class: "flow" }, h("span", { class: "chip" }, icon("devices"), "Computer"), icon("arrow"), h("span", { class: "chip" }, icon("lock"), "HTTPS, outbound only"), icon("arrow"), h("span", { class: "chip" }, icon("org"), "Enterprise Center"))));
}
