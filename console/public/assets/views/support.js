import { h, field, table, pill, when, toast, confirmTyped, banner, clear, empty } from "../dom.js";
import { api } from "../api.js";
export const title = "Remote support";
const STATE_PILL = {
  queued: ["Queued", "info"],
  delivered: ["Waiting local approval", "warn"],
  approved_locally: ["Approved at computer", "warn"],
  declined_locally: ["Declined at computer", ""],
  completed: ["Completed", "ok"],
  cancelled: ["Cancelled", ""],
};

export async function view(app, arg) {
  const [allDevs, actions] = await Promise.all([
    app.data.devices(),
    app.can("devices.read") ? app.data.actions().catch(() => []) : [],
  ]);
  const devs = allDevs.filter((d) => d.status === "active");
  const sel = h("select", { "aria-label": "Computer" }, devs.map((d) => h("option", { value: d.id, selected: d.id === arg }, d.hostname)));
  const doit = async (kind) => {
    const d = devs.find((x) => x.id === sel.value); if (!d) return;
    const wipe = kind === "wipe_request";
    const ok = await confirmTyped({ title: wipe ? `Ask ${d.hostname} to wipe?` : `Lock ${d.hostname}?`, word: d.hostname, action: wipe ? "Send wipe request" : "Lock screen",
      body: h("div", {}, h("p", {}, wipe ? "The computer displays a wipe prompt at its next check-in. Nothing is erased without local confirmation on the machine, and you can cancel the request while it is pending." : "The screen locks at the computer's next check-in (within the hour)."), h("p", { class: "hint" }, "This is recorded in the audit log with your name.")) });
    if (!ok) return;
    try { await api("POST", `/console/api/devices/${d.id}/actions`, { kind, confirm: d.hostname }); app.data.invalidate(); toast(wipe ? "Wipe request queued" : "Lock queued"); app.refresh(); } catch (e) { toast(e.message, true); }
  };
  const lock = app.can("device.lock"), wipe = app.can("device.wipe_request");
  const canCancel = (a) => (a.state === "queued" || a.state === "delivered") && (a.kind === "lock" ? lock : wipe);
  return h("div", {}, h("div", { class: "card" }, h("h2", {}, "Lock or wipe request"),
    lock ? h("div", {}, field("Computer", sel), h("div", { class: "row" }, h("button", { type: "button", onclick: () => doit("lock") }, "Lock the screen…"),
      wipe ? h("button", { type: "button", class: "danger", onclick: () => doit("wipe_request") }, "Request a wipe…") : null),
      h("p", { class: "hint" }, "Actions are delivered at the computer's next hourly check-in. Wipe requests require local approval on the computer.")) : banner("Your role cannot send remote actions.", "warn")),
    h("div", { class: "card" }, h("h2", {}, "Action status & local confirmation"),
      table([
        { head: "When", cell: (a) => when(a.requested_at), sort: (a) => a.requested_at },
        { head: "Computer", cell: (a) => h("a", { href: `#/devices/${a.device_id}` }, a.hostname), sort: (a) => a.hostname },
        { head: "Action", cell: (a) => pill(a.kind === "lock" ? "Lock" : "Wipe", a.kind === "lock" ? "info" : "bad") },
        { head: "Status", cell: (a) => { const [txt, k] = STATE_PILL[a.state] || [a.state, ""]; return pill(txt, k); } },
        { head: "Requested by", cell: (a) => a.requested_by },
        { head: "", cell: (a) => canCancel(a) ? h("button", { type: "button", onclick: async () => {
          try { await api("DELETE", `/v1/devices/${a.device_id}/actions/${a.id}`); app.data.invalidate(); toast("Request cancelled"); app.refresh(); } catch (e) { toast(e.message, true); }
        } }, "Cancel") : null }], actions, { label: "Remote actions", empty: "None yet." })));
}
