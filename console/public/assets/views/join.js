import { h, field, clear, copyBtn, toggle, toast } from "../dom.js";
import { api } from "../api.js";
import { act, input, select } from "./deploy-ui.js";
export const title = "Add a computer";

export async function view(app) {
  const t = await app.data.tenant(), out = h("div", { class: "stack-y" });
  app.head({ sub: "Make a code, run one command on the computer, done.", back: ["devices", "Computers"] });
  const rings = Object.keys(t.rings), wave = select({}, rings.map((r) => [r, r]), "standard"), groups = input({ placeholder: "finance, laptops" }), mins = select({}, [["60", "An hour"], ["480", "8 hours"], ["1440", "A day"]], "60"), tpm = h("input", { type: "checkbox" });
  const can = app.can("joincode.create");
  const make = async () => {
    const r = await api("POST", "/v1/join-codes", { ring: wave.value, ttl_minutes: Number(mins.value), groups: groups.value.split(",").map((x) => x.trim()).filter(Boolean), require_tpm: tpm.checked });
    app.data.invalidate();
    const cmd = `sudo obuntu-enterprise join --cloud ${app.session.server.origin} --code ${r.code} --fingerprint ${t.fingerprint}${r.require_tpm ? " --tpm" : ""}`;
    clear(out, h("p", { class: "lead" }, "Run this on the computer. It works once."), h("div", { class: "cmd" }, h("pre", {}, cmd), copyBtn(cmd, "Copy command")),
      h("p", { class: "muted" }, "Rather not use a terminal? Open Setup, Security, Organisation on the computer and type the code ", h("code", {}, r.code), `. It works until ${new Date(r.expires_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`),
      h("p", { class: "waiting", role: "status" }, h("span", { class: "spin" }), "Waiting for the computer…"));
    const had = new Set((await app.data.devices()).map((d) => d.id));
    app.live(async () => { app.data.invalidate(); const d = (await app.data.devices()).find((x) => !had.has(x.id)); if (d) { toast(`${d.hostname} has joined`); app.go("devices/" + d.id); return false; } return true; }, 4000);
  };
  return h("div", { class: "stack-y wide" }, can ? h("section", { class: "form" }, h("div", { class: "form-grid" }, field("Groups", groups, "Optional. Separate with commas."), rings.length > 1 ? field("Wave", wave, "Decides when it gets changes.") : null, field("The code works for", mins)),
    toggle(tpm, "Only accept a computer with a security chip", "Its identity is then tied to the hardware (TPM 2.0) and can't be copied."), h("div", { class: "row" }, act("Make a code", make, { cls: "primary" }))) : h("p", { class: "muted" }, "Your role can't add computers."), out,
    h("details", { class: "more" }, h("summary", {}, "How a computer knows it is really you"), h("p", { class: "muted" }, "Each computer remembers your organisation's key when it joins and refuses rules signed by anyone else. The command checks this fingerprint: ", h("code", {}, t.fingerprint)),
      app.can("tenant.manage") && !app.session.server.directory && app.session.server.saas_mode ? region(app, t) : null));
}
function region(app, t) {
  const s = select({}, [["global", "Anywhere"], ["eu", "European Union"], ["uk", "United Kingdom"], ["us", "United States"], ["fedramp", "United States, FedRAMP"]], t.jurisdiction || "global");
  return h("div", { class: "row" }, field("Where your data is kept", s), act("Save", async () => { await api("PATCH", "/v1/tenant", { jurisdiction: s.value }); app.data.invalidate(); toast("Saved"); }));
}
