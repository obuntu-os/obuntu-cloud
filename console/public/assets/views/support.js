import { h, field, ts, toast } from "../dom.js";
import { api } from "../api.js";
import { act, ask, input, select } from "./deploy-ui.js";
import { noneYet } from "./devices.js";
export const title = "Lock or wipe";
export const subtitle = "For a lost or stolen computer. It acts at the next check-in, within the hour.";
const STATE = { queued: ["busy", "Waiting for the computer"], delivered: ["busy", "Waiting for a yes at the computer"], approved_locally: ["busy", "Approved at the computer"], declined_locally: ["", "Refused at the computer"], completed: ["ok", "Done"], cancelled: ["", "Withdrawn"] };

export async function view(app, id) {
  const [all, actions] = await Promise.all([app.data.devices(), app.data.actions().catch(() => [])]);
  const devs = all.filter((d) => d.status === "active"), lock = app.can("device.lock"), wipe = app.can("device.wipe_request");
  if (!devs.length && !actions.length) return noneYet(app, "When a computer you manage is lost or stolen, you can lock or wipe it here.");
  const sel = select({ "aria-label": "Computer" }, devs.map((d) => [d.id, d.hostname]), id);
  const go = (kind, t, text, ok) => { const d = devs.find((x) => x.id === sel.value), n = input({ required: true });
    ask({ title: `${t} ${d.hostname}?`, text, fields: [field(`Type ${d.hostname} to confirm`, n)], ok, danger: kind !== "lock", onok: async () => { await api("POST", `/console/api/devices/${d.id}/actions`, { kind, confirm: n.value }); app.data.invalidate(); toast("Asked. You can follow it below."); app.refresh(); } }); };
  const one = (t, text, b) => h("li", {}, h("div", { class: "rowlink still" }, h("span", { class: "row-main" }, h("b", {}, t), h("span", { class: "sub" }, text)), b));
  return h("div", { class: "stack-y wide" },
    lock && devs.length ? h("section", { class: "form" }, field("Computer", sel), h("ul", { class: "rows" },
      one("Lock the screen", "Nobody gets in without the password.", act("Lock…", () => go("lock", "Lock", "The screen locks at its next check-in.", "Lock"))),
      wipe ? one("Wipe", "Asks the computer to erase itself. Someone at the computer has to say yes, so it can't happen by accident or from outside alone.", act("Wipe…", () => go("wipe_request", "Wipe", "The computer shows the question at its next check-in. Nothing is erased until someone there agrees. You can withdraw it until then.", "Ask to wipe"), { cls: "danger" })) : null)) : lock ? null : h("p", { class: "muted" }, "Your role can't lock or wipe computers."),
    h("section", {}, h("h2", { class: "sec-h" }, "Requests"), actions.length ? h("ul", { class: "rows" }, actions.map((a) => h("li", {}, h("div", { class: "rowlink still" }, h("span", { class: "row-main" }, h("b", {}, `${a.kind === "lock" ? "Lock" : "Wipe"} ${a.hostname}`), h("span", { class: "sub" }, a.requested_by, " · ", ts(a.requested_at))), h("span", { class: "state " + (STATE[a.state] || [""])[0] }, (STATE[a.state] || ["", a.state])[1]),
      ["queued", "delivered"].includes(a.state) && (a.kind === "lock" ? lock : wipe) ? act("Withdraw", async () => { await api("DELETE", `/v1/devices/${a.device_id}/actions/${a.id}`); app.data.invalidate(); app.refresh(); }, { cls: "sm" }) : null)))) : h("p", { class: "muted" }, "None yet.")));
}
