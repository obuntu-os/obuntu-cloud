import { h, clear, icon, toast, field, plural, seg } from "../dom.js";
import { api } from "../api.js";
import { get, post, state, act, ask, input, glyph, KIND } from "./deploy-ui.js";
export const title = "Projects";

export function newProject(app) {
  const name = input({ required: true, maxlength: 80, placeholder: "Website" });
  ask({ title: "New project", text: "It starts with one environment, production. You can add staging later.", fields: [field("Name", name)], ok: "Make project",
    onok: async () => { const r = await post("/projects", { name: name.value.trim() }); app.go(`projects/${r.id}`); } });
}
const line = (r, s) => h("li", {}, h("a", { class: "rowlink", href: "#/app/" + r.id }, glyph(r.name, r.kind),
  h("span", { class: "row-main" }, h("b", {}, r.name), h("span", { class: "sub" }, r.urls[0] ? r.urls[0].replace(/^https?:\/\//, "") : r.kind === "database" ? "Reachable by the apps in this environment" : KIND[r.kind])),
  h("span", { class: "sub hide-s" }, s?.name || ""), state(r.state), icon("chevron")));

export async function view(app, pid, eid) {
  const d = await get("");
  if (!pid) return all(app, d);
  const p = d.projects.find((x) => x.id === pid);
  if (!p) { app.go("projects"); return h("p", {}, "This project no longer exists."); }
  const envs = d.envs.filter((e) => e.project_id === pid), env = envs.find((e) => e.id === eid) || envs[0];
  const manage = app.can("deploy.manage"), rows = h("div", {});
  app.head({ title: p.name, sub: p.description || null, back: ["projects", "Projects"] });
  const draw = (x) => {
    const list = x.resources.filter((r) => r.env_id === env.id);
    clear(rows, list.length ? h("ul", { class: "rows" }, list.map((r) => line(r, x.servers.find((s) => s.id === r.server_id))))
      : h("div", { class: "blank" }, h("h2", {}, `Nothing in ${env.name} yet`), h("p", {}, "Start with an app or a database. Everything in one environment can reach each other by name."), manage ? h("a", { class: "btn primary", href: "#/new/" + env.id }, icon("plus"), "Add an app or database") : null));
  };
  draw(d);
  app.live(async () => { draw(await get("")); return true; }, 4000);
  if (manage) app.actions(
    act("Rename", () => { const n = input({ value: p.name, required: true, maxlength: 80 }), s = input({ value: p.description, maxlength: 200 });
      ask({ title: "Project", fields: [field("Name", n), field("Description", s)], onok: async () => { await api("PATCH", "/v1/deploy/projects/" + pid, { name: n.value.trim(), description: s.value.trim() }); app.refresh(); } }); }, { cls: "ghost" }),
    d.resources.some((r) => r.project_id === pid) ? null : act("Delete project", () => ask({ title: `Delete ${p.name}?`, text: "The project is empty, so nothing on your servers changes.", ok: "Delete", danger: true, onok: async () => { await api("DELETE", "/v1/deploy/projects/" + pid); app.go("projects"); } }), { cls: "ghost" }),
    d.resources.some((r) => r.env_id === env.id) ? h("a", { class: "btn primary", href: "#/new/" + env.id }, icon("plus"), "Add") : null);
  return h("div", { class: "stack-y wide" }, h("div", { class: "row" }, seg(envs.map((e) => [e.id, e.name]), env.id, (v) => app.go(`projects/${pid}/${v}`), "Environment"),
    manage ? act("Add environment", () => { const n = input({ required: true, placeholder: "staging" });
      ask({ title: "New environment", text: "A separate copy with its own apps, databases and variables, for trying things first.", fields: [field("Name", n)], ok: "Add", onok: async () => { const r = await post(`/projects/${pid}/envs`, { name: n.value }); app.go(`projects/${pid}/${r.id}`); } }); }, { cls: "ghost", icon: "plus" }) : null,
    manage && envs.length > 1 && !d.resources.some((r) => r.env_id === env.id) ? act(`Delete ${env.name}`, async () => { await api("DELETE", "/v1/deploy/envs/" + env.id); toast(`${env.name} was deleted`); app.go("projects/" + pid); }, { cls: "ghost" }) : null), rows);
}
function all(app, d) {
  app.head({ title: "Projects", sub: d.projects.length ? "Each project keeps an app and what it needs together." : null });
  const manage = app.can("deploy.manage");
  if (!d.projects.length) return h("div", { class: "blank" }, h("h2", {}, "No projects yet"), h("p", {}, "A project keeps an app and its database together, for example Website or Webshop."), manage ? act("Make your first project", () => newProject(app), { cls: "primary", icon: "plus" }) : null);
  if (manage) app.actions(act("New project", () => newProject(app), { cls: "primary", icon: "plus" }));
  return h("ul", { class: "rows wide" }, d.projects.map((p) => {
    const rs = d.resources.filter((r) => r.project_id === p.id), bad = rs.filter((r) => r.state === "failed").length;
    return h("li", {}, h("a", { class: "rowlink", href: "#/projects/" + p.id }, glyph(p.name, "project"), h("span", { class: "row-main" }, h("b", {}, p.name), h("span", { class: "sub" }, p.description || rs.map((r) => r.name).slice(0, 5).join(", ") || "Empty")),
      rs.length ? h("span", { class: "state " + (bad ? "bad" : rs.some((r) => r.state === "starting") ? "busy" : rs.some((r) => r.state === "running") ? "ok" : "") }, bad ? `${bad} not working` : plural(rs.length, "app")) : null, icon("chevron")));
  }));
}
