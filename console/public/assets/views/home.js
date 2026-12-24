import { h, icon, ts, plural } from "../dom.js";
import { get, state, active, JOB, jobState, glyph } from "./deploy-ui.js";
export const title = "Home";

/** What to do next, for an organisation that is just starting. */
export function steps(app, d) {
  const done = [d.servers.some((s) => s.joined), d.projects.length > 0, d.resources.length > 0];
  const env = d.envs[0];
  const list = [
    ["Connect a server", "Any Ubuntu computer: a rented server, an old PC, or this one. You paste one command.", "servers"],
    ["Make a project", "A project keeps an app and its database together.", "projects"],
    ["Deploy something", "From a Git repository, a container image, or the ready-made list.", env ? "new/" + env.id : "projects"]];
  const next = done.indexOf(false);
  return h("ol", { class: "steps" }, list.map(([t, s, go], i) => h("li", { class: done[i] ? "done" : i === next ? "next" : "" },
    h("span", { class: "step-n", "aria-hidden": "true" }, done[i] ? icon("check") : String(i + 1)),
    h("div", {}, h("h3", {}, t), h("p", {}, s)),
    done[i] ? h("span", { class: "sub" }, "Done") : i === next && app.can("deploy.manage") ? h("a", { class: "btn primary", href: "#/" + go }, t) : null)));
}

export async function view(app) {
  const box = h("div", { class: "stack-y wide" });
  const d0 = await get("");
  const devices = app.can("devices.read") ? await app.data.devices().catch(() => []) : [];
  const draw = (d) => {
    const broken = d.resources.filter((r) => r.state === "failed"), off = d.servers.filter((s) => s.joined && !s.online), up = d.resources.filter((r) => r.state === "running").length;
    const going = d.resources.filter((r) => r.state === "starting").length;
    const old = devices.filter((x) => x.status === "active" && x.security_updates_pending);
    const attention = [
      ...off.map((s) => ({ t: `${s.name} is not reporting`, s: ["Last heard from ", ts(s.last_seen)], go: "servers/" + s.id })),
      ...broken.map((r) => ({ t: `${r.name} is not working`, s: r.state_note || "Open it to see why", go: "app/" + r.id })),
      ...d.servers.filter((s) => s.online && s.facts.proxy_error).map((s) => ({ t: `${s.name}: web addresses don't work`, s: s.facts.proxy_error, go: "servers/" + s.id })),
      ...(old.length ? [{ t: `${plural(old.length, "computer")} waiting for security updates`, s: old.slice(0, 3).map((x) => x.hostname).join(", "), go: "updates" }] : [])];
    app.head({ title: !d.resources.length ? "Let's put something online" : attention.length ? `${plural(attention.length, "thing needs", "things need")} your attention` : going ? `${plural(going, "deployment")} under way` : up === d.resources.length ? "Everything is running" : "Nothing needs your attention",
      sub: d.resources.length ? `${up} of ${plural(d.resources.length, "app and database", "apps and databases")} running on ${plural(d.servers.length, "server")}` : "Three steps, and your first app has its own web address." });
    const jobs = d.jobs.filter((j) => j.kind !== "backup" || j.state === "failed").slice(0, 8);
    box.replaceChildren();
    if (!d.resources.length) box.appendChild(steps(app, d));
    if (attention.length) box.appendChild(h("ul", { class: "rows alert" }, attention.map((a) => h("li", {}, h("a", { class: "rowlink", href: "#/" + a.go }, h("span", { class: "state bad" }), h("span", { class: "row-main" }, h("b", {}, a.t), h("span", { class: "sub" }, a.s)), icon("chevron"))))));
    if (d.resources.length) box.appendChild(h("section", {}, h("h2", { class: "sec-h" }, "Your apps"), h("ul", { class: "rows" }, d.resources.map((r) => h("li", {}, h("a", { class: "rowlink", href: "#/app/" + r.id }, glyph(r.name, r.kind),
      h("span", { class: "row-main" }, h("b", {}, r.name), h("span", { class: "sub" }, `${d.projects.find((p) => p.id === r.project_id)?.name} · ${d.envs.find((e) => e.id === r.env_id)?.name}`)), state(r.state), icon("chevron")))))));
    if (jobs.length) box.appendChild(h("section", {}, h("h2", { class: "sec-h" }, "Recent"), h("ul", { class: "rows" }, jobs.map((j) => { const r = d.resources.find((x) => x.id === j.resource_id); return h("li", {},
      h("a", { class: "rowlink", href: r ? `#/app/${r.id}/job/${j.id}` : "#/home" }, jobState(j.state), h("span", { class: "row-main" }, h("b", {}, r?.name || "Removed"), h("span", { class: "sub" }, `${JOB[j.kind] || j.kind}${j.cause ? " · " + j.cause : ""}`)), h("span", { class: "sub" }, ts(j.created_at)), icon("chevron"))); }))));
    if (devices.length) box.appendChild(h("section", {}, h("h2", { class: "sec-h" }, "Computers"), h("p", { class: "muted" }, `${plural(devices.filter((x) => x.status === "active").length, "computer")} managed here. `, h("a", { href: "#/devices" }, "See how they are doing"))));
    return d.jobs.some(active);
  };
  draw(d0);
  app.live(async () => { draw(await get("")); return true; }, 5000);
  if (d0.envs[0] && d0.resources.length && app.can("deploy.manage")) app.actions(h("a", { class: "btn primary", href: "#/new/" + d0.envs[0].id }, icon("plus"), "New app"));
  return box;
}
