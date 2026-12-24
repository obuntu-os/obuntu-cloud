import { h, clear, icon, toast, field, plural, toggle, banner } from "../dom.js";
import { api } from "../api.js";
import { get, post, act, ask, input, bytes, state, glyph, copyBtn } from "./deploy-ui.js";
export const title = "Servers";
const online = (s) => h("span", { class: "state " + (s.online ? "ok" : s.joined ? "bad" : "busy") }, s.online ? "Connected" : s.joined ? "Not reporting" : "Waiting to connect");
const meter = (label, used, total, text) => h("div", { class: "meter" }, h("div", { class: "row" }, h("span", {}, label), h("span", { class: "spacer" }), h("span", { class: "sub" }, text)),
  h("div", { class: "bar" + (total && used / total > 0.9 ? " bad" : ""), role: "img", "aria-label": `${label}: ${text}` }, h("i", { vars: { "--v": total ? Math.min(100, (100 * used) / total) : 0 } })));

export function addServer(app) {
  const name = input({ required: true, maxlength: 80, placeholder: "Server at home" });
  ask({ title: "Connect a server", text: "Use any computer with Ubuntu 24.04 or newer. It connects outwards to this page, so you don't share a password or open a port for management.", fields: [field("Name", name)], ok: "Continue",
    onok: async () => { const r = await post("/servers", { name: name.value.trim() }); codes.set(r.id, r.code); app.go("servers/" + r.id); } });
}
const codes = new Map();                       // install codes live in this tab only; they are shown once

export async function view(app, id) {
  const d = await get("");
  const manage = app.can("deploy.manage");
  if (id) return one(app, d, id, manage);
  app.head({ title: "Servers", sub: d.servers.length ? "Where your apps and databases run." : null });
  if (!d.servers.length) return h("div", { class: "blank" }, h("h2", {}, "No servers yet"), h("p", {}, "A server is any Ubuntu computer that stays on: a rented one, or a PC under your desk. Connecting it takes one command."), manage ? act("Connect a server", () => addServer(app), { cls: "primary", icon: "plus" }) : null);
  if (manage) app.actions(act("Connect a server", () => addServer(app), { cls: "primary", icon: "plus" }));
  const box = h("ul", { class: "rows wide" });
  const draw = (x) => clear(box, x.servers.map((s) => h("li", {}, h("a", { class: "rowlink", href: "#/servers/" + s.id }, glyph(s.name, "server"), h("span", { class: "row-main" }, h("b", {}, s.name),
    h("span", { class: "sub" }, s.joined ? `${plural(x.resources.filter((r) => r.server_id === s.id || r.replicas?.some((rep) => rep.server_id === s.id)).length, "app")} · ${bytes(s.facts.mem_used)} of ${bytes(s.facts.mem_total)} memory` : "Run the command to finish")), online(s), icon("chevron")))));
  draw(d); app.live(async () => { draw(await get("")); return true; }, 4000);
  return box;
}
async function one(app, d, id, manage) {
  let s = d.servers.find((x) => x.id === id);
  if (!s) { app.go("servers"); return h("p", {}, "This server was removed."); }
  app.head({ title: s.name, back: ["servers", "Servers"], state: online(s) });
  if (!s.joined) return connect(app, s, manage);
  const stats = h("div", { class: "meters" }), note = h("div", {});
  const draw = (x) => {
    const f = x.facts;
    clear(stats, meter("Processor", f.cpu_pct ?? 0, 100, `${Math.round(f.cpu_pct ?? 0)}% of ${plural(f.cpus, "core")}`), meter("Memory", f.mem_used, f.mem_total, `${bytes(f.mem_used)} of ${bytes(f.mem_total)}`), meter("Disk", f.disk_used, f.disk_total, `${bytes(f.disk_used)} of ${bytes(f.disk_total)}`));
    clear(note, !x.online ? banner("This server has stopped reporting. Your apps may well still be running. Check that it is on and has internet; on the server itself, sudo systemctl status obuntu-deployd shows more.", "bad") : f.proxy_error ? banner(f.proxy_error, "bad") : null);
  };
  draw(s);
  app.live(async () => { const x = (await get("")).servers.find((y) => y.id === id); if (x) { if (x.online !== s.online) app.head({ state: online(x) }); s = x; draw(x); } return true; }, 4000);
  const rs = d.resources.filter((r) => r.server_id === id || r.replicas?.some((rep) => rep.server_id === id));
  const dom = input({ value: s.domain, placeholder: "apps.example.com", disabled: !manage }), tls = h("input", { type: "checkbox", checked: s.https, disabled: !manage });
  if (manage) app.actions(act("Rename", () => { const n = input({ value: s.name, required: true, maxlength: 80 }); ask({ title: "Rename server", fields: [field("Name", n)], onok: async () => { await api("PATCH", "/v1/deploy/servers/" + id, { name: n.value.trim() }); app.refresh(); } }); }, { cls: "ghost" }),
    act("Remove", () => rs.length ? toast(`Remove the ${plural(rs.length, "app")} on this server first`, true) : ask({ title: `Remove ${s.name}?`, text: "It can no longer get work from here. To clean up the server itself, run: sudo sh /usr/local/lib/obuntu-deployd/install.sh --remove", ok: "Remove", danger: true, onok: async () => { await api("DELETE", "/v1/deploy/servers/" + id); app.go("servers"); } }), { cls: "ghost" }));
  return h("div", { class: "stack-y wide" }, note, stats,
    h("section", {}, h("h2", { class: "sec-h" }, "On this server"), rs.length ? h("ul", { class: "rows" }, rs.map((r) => {
      const rep = r.server_id === id ? null : r.replicas.find((x) => x.server_id === id);
      return h("li", {}, h("a", { class: "rowlink", href: "#/app/" + r.id }, glyph(r.name, r.kind), h("span", { class: "row-main" }, h("b", {}, r.name), h("span", { class: "sub" }, `${rep ? "replica · " : ""}${bytes((rep ? rep.stats : r.stats).mem)} memory`)), state(rep ? rep.state : r.state), icon("chevron")));
    })) : h("p", { class: "muted" }, "Nothing yet.")),
    h("section", { class: "form" }, h("h2", { class: "sec-h" }, "Web addresses"),
      field("Domain for new apps", dom, "A new app called shop gets shop.apps.example.com. Point *.apps.example.com to this server at your domain provider."),
      toggle(tls, "Secure addresses with HTTPS", "Certificates are requested and renewed for you. Addresses ending in localhost or sslip.io stay on plain HTTP."),
      manage ? h("div", { class: "row" }, act("Save", async () => { await api("PATCH", "/v1/deploy/servers/" + id, { domain: dom.value, https: tls.checked }); toast("Saved. It applies from the next deployment."); app.refresh(); }, { cls: "primary" })) : null),
    h("section", {}, h("h2", { class: "sec-h" }, "Details"), h("p", { class: "muted" }, [s.facts.os, s.facts.arch, `Podman ${s.facts.podman}`, `server program ${s.facts.version}`].filter(Boolean).join(" · "))));
}
function connect(app, s, manage) {
  const box = h("div", { class: "stack-y wide" });
  const draw = () => {
    const code = codes.get(s.id), o = app.session.server.origin;
    const cmd = code ? `curl -fsSL ${o}/agent/install.sh | sudo sh -s -- --url ${o} --code ${code}` : null;
    clear(box, cmd ? [h("p", { class: "lead" }, "Paste this into a terminal on the server. It installs Podman, makes a separate user for your apps, and connects."),
      h("div", { class: "cmd" }, h("pre", {}, cmd), copyBtn(cmd, "Copy command")),
      h("p", { class: "waiting", role: "status" }, h("span", { class: "spin" }), "Waiting for the server. This page continues by itself. The command works once, for an hour.")]
      : h("div", { class: "blank" }, h("h2", {}, "This server has not connected yet"), h("p", {}, "Make a new command. The previous one stops working."),
        manage ? act("Make a command", async () => { codes.set(s.id, (await post(`/servers/${s.id}/code`)).code); draw(); }, { cls: "primary" }) : null),
    manage ? h("div", { class: "row" }, act("Remove this server", async () => { await api("DELETE", "/v1/deploy/servers/" + s.id); app.go("servers"); }, { cls: "ghost" })) : null);
  };
  draw();
  app.live(async () => { const x = (await get("")).servers.find((y) => y.id === s.id); if (x?.joined) { codes.delete(s.id); toast(`${s.name} is connected`); app.refresh(); return false; } return true; }, 2000);
  return box;
}
