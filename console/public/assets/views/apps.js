import { h, table, card, pct } from "../dom.js";
import { sectionsCard } from "./policyview.js";
export const title = "Apps";
export const subtitle = "Software sources (apt, Flatpak, Snap), browser extensions, and what Obuntu AI and dictation may do.";
export async function view(app) {
  const devs = app.can("devices.read") ? (await app.data.devices()).filter((d) => d.status === "active") : [];
  const by = new Map(); for (const d of devs) by.set(d.os_version || "no report", (by.get(d.os_version || "no report") || 0) + 1);
  return h("div", { class: "stack-y" }, await sectionsCard(app, ["apt", "flatpak", "snap", "browser", "ai", "voice"]),
    card("Obuntu versions in use", { icon: "apps", count: by.size, flush: !!by.size },
      table([{ head: "Version", cell: ([v]) => h("span", { class: "mono" }, v), sort: ([v]) => v },
        { head: "Share", cell: ([, n]) => h("div", { class: "bar thin inline" }, h("i", { vars: { "--v": pct(n, devs.length) } })) },
        { head: "Computers", cell: ([, n]) => n, num: true, sort: ([, n]) => n }], [...by.entries()], { label: "Versions", empty: "No computers yet." })));
}
