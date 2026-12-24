import { h, clear, icon, field, banner, toggle } from "../dom.js";
import { get, post, act, input, select, glyph } from "./deploy-ui.js";
import { varEditor } from "./vars.js";
export const title = "Add";

export async function view(app, envId, type, tpl) {
  const [d, cat] = await Promise.all([get(""), get("/catalog")]);
  const env = d.envs.find((e) => e.id === envId), p = env && d.projects.find((x) => x.id === env.project_id);
  if (!env) { app.go("projects"); return h("p", {}, "This environment no longer exists."); }
  const here = "new/" + envId, servers = d.servers.filter((s) => s.joined);
  if (!servers.length) {
    app.head({ title: "Connect a server first", back: ["projects/" + p.id, p.name] });
    return h("div", { class: "blank" }, h("p", {}, "Apps need somewhere to run. Any Ubuntu computer will do."), h("a", { class: "btn primary", href: "#/servers" }, "Connect a server"));
  }
  if (!type) return pick(app, cat, here, p, env);
  const db = type === "database" && cat.databases.find((x) => x.id === tpl), svc = type === "service" && cat.services.find((x) => x.id === tpl);
  if (type === "database" && !db || type === "service" && !svc || !["git", "image", "compose", "database", "service"].includes(type)) { app.go(here); return h("p", {}, ""); }
  app.head({ title: type === "compose" ? "From a Compose file" : type === "git" ? "From a Git repository" : type === "image" ? "From a container image" : (db || svc).label, sub: (db || svc)?.about || null, back: [here, "Choose something else"] });

  const err = h("p", { class: "form-err", role: "alert" });
  const name = input({ maxlength: 80, required: true, value: db ? "Database" : svc ? svc.label : "", placeholder: "Webshop" });
  let named = !!(db || svc);
  name.addEventListener("input", () => { named = true; });
  const guess = (v) => { if (named) return; const n = v.replace(/\.git$/, "").replace(/[:@][^/]*$/, "").split("/").filter(Boolean).pop() || ""; name.value = n.replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase()); };
  const online = servers.find((s) => s.online) || servers[0];
  const server = select({ "aria-label": "Server" }, servers.map((s) => [s.id, s.name + (s.online ? "" : " (not reporting)")]), online.id);
  const url = input({ required: true, placeholder: "github.com/you/app", oninput: () => guess(url.value) });
  const branch = input({ value: "main", required: true }), token = h("input", { type: "password", autocomplete: "new-password", placeholder: "Only for a private repository" });
  const image = input({ required: true, placeholder: "nginx or ghcr.io/you/app:1.2", oninput: () => guess(image.value) });
  const build = select({}, [["auto", "Find out by itself"], ["dockerfile", "Dockerfile in the repository"], ["static", "Website without a server part"]], "auto");
  const dir = input({ placeholder: "Leave empty for the whole repository" }), start = input({ placeholder: "npm start" }), bcmd = input({ placeholder: "npm run build" }), pub = input({ placeholder: "dist" });
  const port = input({ type: "number", min: 1, max: 65535, value: type === "image" ? "80" : "3000" }), domain = input({ placeholder: online.domain ? `Filled in for you: name.${online.domain}` : "app.example.com" });
  const folder = input({ placeholder: "/app/data" }), version = db ? select({}, db.versions.map((v) => [v, "Version " + v]), db.versions[0]) : null;
  const vars = varEditor([], { envName: env.name, others: d.resources.filter((r) => r.env_id === envId) });
  const advanced = h("details", { class: "more" }, h("summary", {}, "More settings"), h("div", { class: "form-grid" },
    type === "git" ? [field("How to build it", build, "Dockerfile, Node.js, Python, Go and plain websites are recognised."), field("Folder", dir), field("Build command", bcmd), field("Start command", start), field("Built website folder", pub, "Only for a website that is built first.")] : null,
    field("Folder to keep", folder, "Files the app writes here survive a new version. Everything else starts clean.")));
  const file = h("textarea", { rows: 14, required: true, spellcheck: "false", placeholder: "services:\n  web:\n    image: nginx\n    ports: [\"80\"]" }), part = input({ placeholder: "Found by its port" }), cport = input({ type: "number", min: 1, max: 65535, placeholder: "Found in the file" });
  const isCompose = type === "compose", isApp = type === "git" || type === "image";
  const go = h("button", { type: "submit", class: "primary big" }, "Deploy");
  const form = h("form", { class: "form wide", onsubmit: async (e) => {
    e.preventDefault(); clear(err); go.disabled = true;
    try {
      const b = { env_id: envId, server_id: server.value, name: name.value.trim(), kind: isApp ? "app" : isCompose ? "service" : type, template: isCompose ? "compose" : tpl, version: version?.value };
      if (domain.value.trim()) b.domains = domain.value.split(/[\s,]+/).filter(Boolean);
      if (isApp) {
        b.source = type === "git" ? { type, url: url.value.trim(), branch: branch.value.trim(), dir: dir.value.trim() } : { type, image: image.value.trim() };
        if (type === "git") { b.build = { type: build.value, start_command: start.value, build_command: bcmd.value, publish_dir: pub.value }; if (token.value) b.git_token = token.value; }
        b.port = Number(port.value); b.vars = vars.value();
        if (folder.value.trim()) b.volumes = [{ path: folder.value.trim() }];
      }
      if (isCompose) { b.compose = file.value; b.main = part.value.trim(); if (cport.value) b.port = Number(cport.value); b.vars = vars.value(); }
      const r = await post("/resources", b);
      app.go(`app/${r.id}/job/${r.job_id}`);
    } catch (x) { clear(err, x.message); go.disabled = false; err.scrollIntoView?.({ block: "nearest" }); }
  } },
  type === "git" ? [field("Repository", url), h("div", { class: "form-grid" }, field("Branch", branch), field("Access token", token, "Stored encrypted. Read-only access is enough."))] : null,
  type === "image" ? field("Image", image) : null,
  isCompose ? field("Compose file", file, "Each part needs a ready image, and storage as named volumes. Things that reach outside a container are refused, with the reason.") : null,
  h("div", { class: "form-grid" }, field("Name", name), servers.length > 1 ? field("Server", server) : null, version ? field("Version", version) : null),
  isApp ? h("div", { class: "form-grid" }, field("Port the app listens on", port, "The app also gets this as PORT."), field("Web address", domain, "Leave empty to use the one we fill in.")) : null,
  isCompose ? h("div", { class: "form-grid" }, field("Web address", domain, "Leave empty to use the one we fill in."), field("Which part is the website", part), field("Its port", cport)) : null,
  svc ? field("Web address", domain, svc.https ? "This app only works with HTTPS, so give it a real domain that points to the server." : "Leave empty to use the one we fill in.") : null,
  db ? banner("The password is made for you. Other apps in this environment connect with one click. It is not reachable from the internet, and it is backed up every day.") : null,
  isApp || isCompose ? h("section", {}, h("h2", { class: "sec-h" }, "Variables"), isCompose ? h("p", { class: "muted" }, "Filled in where the file says ${NAME}.") : null, vars.el) : null, isApp ? advanced : null, err, h("div", { class: "row" }, go, h("span", { class: "sub" }, `to ${p.name}, ${env.name}`)));
  return form;
}

function pick(app, cat, here, p, env) {
  app.head({ title: "What do you want to run?", sub: `In ${p.name}, ${env.name}`, back: [`projects/${p.id}/${env.id}`, p.name] });
  const q = input({ type: "search", placeholder: "Search", "aria-label": "Search what to run" }), box = h("div", { class: "stack-y" });
  const groups = [["Your own app", [["git", "Git repository", "Builds your code, and again after every push", "git"], ["image", "Container image", "Runs an image from Docker Hub, GitHub or your own registry", "image"], ["compose", "Compose file", "Several parts that belong together, from a docker-compose.yml", "compose"]]],
    ["Databases", cat.databases.map((x) => ["database/" + x.id, x.label, x.about, "database"])], ["Ready-made apps", cat.services.map((x) => ["service/" + x.id, x.label, x.about, "service"])]];
  const draw = () => { const n = q.value.trim().toLowerCase();
    const hit = groups.map(([g, l]) => [g, l.filter((x) => !n || `${x[1]} ${x[2]}`.toLowerCase().includes(n))]).filter(([, l]) => l.length);
    clear(box, hit.length ? hit.map(([g, l]) => h("section", {}, h("h2", { class: "sec-h" }, g), h("ul", { class: "rows two" }, l.map(([go, t, s, k]) => h("li", {}, h("a", { class: "rowlink", href: `#/${here}/${go}` }, glyph(t, k), h("span", { class: "row-main" }, h("b", {}, t), h("span", { class: "sub" }, s)), icon("chevron"))))))) : h("p", { class: "muted" }, "Nothing by that name. Any container image works too: choose Container image."));
  };
  q.addEventListener("input", draw); draw();
  return h("div", { class: "stack-y wide" }, q, box);
}
