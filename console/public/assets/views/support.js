import { h, field, table, pill, stat, ts, toast, confirmTyped, banner, card, btn, icon, metric } from "../dom.js";
import { api } from "../api.js";
export const title = "Remote support";
export const subtitle = "Guarded remote lock and wipe requests, delivered at the computer's next check-in.";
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
  const open = actions.filter((a) => a.state === "queued" || a.state === "delivered" || a.state === "approved_locally");
  const consoleCard = lock ? card("Remote action console", { icon: "support", sub: "Actions are delivered at the computer's next hourly check-in. Wipe requests also need local approval on the computer." },
    devs.length ? h("div", { class: "stack-y" }, field("Target computer", sel),
      h("div", { class: "act-grid" },
        h("div", { class: "act-panel" }, h("div", { class: "act-h" }, h("span", { class: "act-i" }, icon("lock")), h("div", {}, h("b", {}, "Screen lock"), h("p", { class: "sub" }, "Locks the session; the person signs in again."))),
          btn("Lock the screen…", () => doit("lock"), { icon: "lock" })),
        wipe ? h("div", { class: "act-panel danger" }, h("div", { class: "act-h" }, h("span", { class: "act-i" }, icon("wipe")), h("div", {}, h("b", {}, "Wipe request"), h("p", { class: "sub" }, "Asks the computer to erase itself after local confirmation."))),
          btn("Request a wipe…", () => doit("wipe_request"), { cls: "danger", icon: "wipe" })) : null))
      : h("p", { class: "sub" }, "No joined computers.")) : banner("Your role cannot send remote actions.", "warn");
  return h("div", { class: "stack-y" },
    h("div", { class: "metrics three" },
      metric("Open requests", open.length, { icon: "support", kind: open.length ? "warn" : null, note: "queued or awaiting local approval" }),
      metric("Completed", actions.filter((a) => a.state === "completed").length, { icon: "check", note: "all time" }),
      metric("Reachable computers", devs.length, { icon: "devices", note: "joined and eligible" })),
    consoleCard,
    card("Action status & local confirmation", { icon: "terminal", count: actions.length, flush: !!actions.length },
      table([
        { head: "Requested", cell: (a) => ts(a.requested_at), sort: (a) => a.requested_at },
        { head: "Computer", cell: (a) => h("a", { class: "host", href: `#/devices/${a.device_id}` }, a.hostname), sort: (a) => a.hostname },
        { head: "Action", cell: (a) => pill(a.kind === "lock" ? "Lock" : "Wipe", a.kind === "lock" ? "info" : "bad") },
        { head: "Status", cell: (a) => { const [txt, k] = STATE_PILL[a.state] || [a.state, ""]; return stat(txt, k); } },
        { head: "Requested by", cell: (a) => a.requested_by },
        { head: "", cls: "act", cell: (a) => canCancel(a) ? btn("Cancel", async () => {
          try { await api("DELETE", `/v1/devices/${a.device_id}/actions/${a.id}`); app.data.invalidate(); toast("Request cancelled"); app.refresh(); } catch (e) { toast(e.message, true); }
        }, { cls: "sm ghost" }) : null }], actions, { label: "Remote actions", empty: "No remote actions yet." })));
}
