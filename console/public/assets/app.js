// Obuntu Enterprise Center (web): shell, sign-in, routing. No framework, no external requests.
import { h, clear, banner, field, icon, dot } from "./dom.js";
import { boot, directoryLogin, logout, setTenant } from "./api.js";
import { makeData } from "./data.js";

export const NAV = [
  ["overview", "Overview", () => import("./views/overview.js")],
  ["devices", "Devices & inventory", () => import("./views/devices.js")],
  ["users", "Users & groups", () => import("./views/users.js")],
  ["join", "Join / Leave", () => import("./views/join.js")],
  ["policy", "Policy & permissions", () => import("./views/policy.js")],
  ["network", "Network & access", () => import("./views/network.js")],
  ["apps", "Apps", () => import("./views/apps.js")],
  ["updates", "Updates", () => import("./views/updates.js")],
  ["diagnostics", "Diagnostics", () => import("./views/diagnostics.js")],
  ["compliance", "Compliance", () => import("./views/compliance.js")],
  ["support", "Remote support", () => import("./views/support.js")],
];
/** Navigation categories, in rail order. Every NAV id appears exactly once. */
export const GROUPS = [
  ["Overview", ["overview"]],
  ["Directory & endpoints", ["devices", "users", "join"]],
  ["Policy & governance", ["policy", "network", "apps"]],
  ["Security & operations", ["updates", "compliance", "diagnostics", "support"]],
];
const groupOf = (id) => (GROUPS.find(([, ids]) => ids.includes(id)) || GROUPS[0])[0];
const navItem = (id) => NAV.find((n) => n[0] === id);

const root = document.getElementById("app");
let drawNow = null, openPalette = null;
addEventListener("hashchange", () => drawNow?.());
addEventListener("keydown", (e) => {
  if (!openPalette) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || "") || e.target?.isContentEditable;
  if ((e.key === "k" || e.key === "K") && (e.ctrlKey || e.metaKey)) { e.preventDefault(); openPalette(); }
  else if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); openPalette(); }
});
const THEMES = [["auto", "System", "system"], ["light", "Light", "sun"], ["dark", "Dark", "moon"]];
const theme = () => { try { const t = sessionStorage.getItem("theme"); return THEMES.some((x) => x[0] === t) ? t : "auto"; } catch { return "auto"; } };
const applyTheme = (t) => { document.documentElement.dataset.theme = t; try { sessionStorage.setItem("theme", t); } catch { /* private mode */ } };   // a preference only, never a credential

const brand = (sub) => h("span", { class: "lockup" }, h("img", { src: "assets/logo.svg", width: 28, height: 28, alt: "" }),
  h("span", { class: "lockup-t" }, h("b", {}, "Obuntu"), h("span", {}, sub)));

function signin(login, note) {
  openPalette = null;
  const dir = login.directory;
  const u = h("input", { type: "text", autocomplete: "username", required: true, "aria-label": "User name", spellcheck: "false" });
  const p = h("input", { type: "password", autocomplete: "current-password", required: true, "aria-label": "Password" });
  const err = h("div", { class: "auth-err", "aria-live": "polite" });
  const submit = h("button", { type: "submit", class: (login.oidc ? "" : "primary ") + "block" }, "Sign in with " + (dir?.realm || "the directory"), icon("arrow"));
  const form = h("form", { onsubmit: async (e) => {
    e.preventDefault(); clear(err); submit.disabled = true;
    try { await directoryLogin(u.value.trim(), p.value); p.value = ""; start(); }
    catch (x) { p.value = ""; clear(err, banner(x.status === 429 ? x.message : "That name or password was not accepted.", "bad")); }
    finally { submit.disabled = false; }
  } }, field("User name", u), field("Password", p), submit);
  const realm = dir ? dir.realm : login.oidc ? login.oidc.name : null;
  const CAPS = [
    ["users", "Directory & single sign-on", "Active Directory realms and OpenID Connect providers"],
    ["sign", "Signed policy enforcement", "Ed25519 minisign bundles, verified on every computer"],
    ["compliance", "Posture telemetry", "Security checks and update state, not personal content"],
    ["archive", "Cyber Essentials Plus evidence", "Signed, retention-locked snapshots for assessors"],
  ];
  clear(root, h("main", { id: "main", class: "auth" },
    h("section", { class: "auth-art", "aria-label": "About the Enterprise Center" },
      brand("Enterprise Center"),
      h("div", { class: "auth-pitch" },
        h("p", { class: "eyebrow" }, "Directory · Endpoints · Evidence"),
        h("h1", {}, "One console for every Obuntu computer your organisation runs."),
        h("ul", { class: "auth-caps" }, CAPS.map(([ic, t, d]) => h("li", {}, h("span", { class: "auth-ic" }, icon(ic)), h("div", {}, h("b", {}, t), h("span", {}, d)))))),
      h("div", { class: "auth-foot" }, h("span", { class: "chip" }, dot("ok"), location.host || "this server"), h("span", { class: "chip" }, icon("lock"), "Zero-CDN · Strict CSP"))),
    h("section", { class: "auth-panel" },
      h("div", { class: "auth-card" },
        h("div", { class: "auth-head" }, realm ? h("span", { class: "realm" }, icon(dir ? "org" : "link"), realm) : null,
          h("h2", {}, "Sign in"), h("p", { class: "muted" }, "Use your organisation account. Administrators only.")),
        note ? banner(note, "bad") : null,
        login.oidc ? h("a", { class: "btn primary block", href: "/console/auth/login" }, icon("link"), "Continue with " + login.oidc.name) : null,
        login.oidc && dir ? h("div", { class: "or" }, h("span", {}, "or with the directory")) : null,
        dir ? form : null, err,
        !login.oidc && !dir ? banner("No sign-in method is configured. See docs/OBUNTU-CLOUD.md.", "warn") : null),
      h("p", { class: "auth-legal" }, "Sessions use an HttpOnly cookie. Every sign-in is written to the audit log."))));
}

async function start() {
  let s;
  try { s = await boot(); } catch (e) { return signin({}, e.status === 403 ? e.message : "The service is not reachable. Try again in a minute."); }
  if (s.login) return signin(s.login, new URLSearchParams(location.search).get("error") ? "Sign-in was refused." : null);
  let pending = [];
  const app = { session: s, data: makeData(), tenant: null, go: (r) => { location.hash = "#/" + r; }, refresh: () => draw(),
    can: (c) => !!app.tenant?.caps?.[c], actions: (...k) => { pending = k; } };
  const pick = (id) => { const m = s.memberships.find((x) => x.tenant_id === id) || s.memberships[0]; app.tenant = { ...m }; setTenant(m.tenant_id); app.data.invalidate(); };
  pick(s.memberships[0].tenant_id);
  const main = h("main", { id: "main", class: "main", tabindex: "-1" });
  const side = h("nav", { class: "side", "aria-label": "Sections", id: "side" });
  const scrim = h("div", { class: "scrim", "aria-hidden": "true", onclick: () => side.classList.remove("open") });
  const top = h("header", { class: "top" });
  const who = s.actor.email || s.actor.id;

  openPalette = () => palette(app);

  function chrome() {
    const route = (location.hash.replace(/^#\/?/, "").split("?")[0] || "overview").split("/");
    const cur = navItem(route[0]) || NAV[0];
    clear(side,
      h("div", { class: "side-head" }, h("a", { class: "brand", href: "#/overview" }, brand("Enterprise Center")),
        h("div", { class: "org-badge" }, icon("org"), h("span", { class: "org-n" }, app.tenant.name || "Organisation"), h("span", { class: "org-r" }, app.tenant.role))),
      h("div", { class: "side-nav" }, GROUPS.map(([cat, ids]) => [
        h("div", { class: "nav-cat" }, cat),
        h("ul", { class: "nav-group" }, ids.map((id) => { const [, label] = navItem(id); return h("li", {},
          h("a", { href: "#/" + id, "aria-current": id === cur[0] ? "page" : null, onclick: () => side.classList.remove("open") }, icon(id), h("span", {}, label))); })),
      ])),
      h("div", { class: "side-foot" }, h("span", { class: "chip" }, dot("ok"), s.via === "directory" ? `Directory · ${s.server?.realm || "realm"}` : "Single sign-on"),
        h("span", { class: "chip" }, icon("lock"), "Zero-CDN · Strict CSP")));
    const orgs = s.memberships.length > 1 ? h("select", { class: "org-sel", "aria-label": "Organisation", onchange: (e) => { pick(e.target.value); draw(); } },
      s.memberships.map((m) => h("option", { value: m.tenant_id, selected: m.tenant_id === app.tenant.tenant_id }, m.name || m.tenant_id))) : null;
    const themes = h("div", { class: "seg theme", role: "group", "aria-label": "Colour theme" }, THEMES.map(([t, label, ic]) =>
      h("button", { type: "button", class: "ic-only", "aria-pressed": String(t === theme()), "aria-label": `Theme: ${label}`, title: `Theme: ${label}`, onclick: () => { applyTheme(t); chrome(); } }, icon(ic))));
    clear(top,
      h("button", { type: "button", class: "ghost ic-only menu-btn", "aria-controls": "side", "aria-label": "Menu", onclick: () => side.classList.toggle("open") }, icon("menu")),
      h("ol", { class: "crumbs", "aria-label": "Breadcrumb" }, h("li", {}, app.tenant.name || "Organisation"), h("li", {}, groupOf(cur[0])), h("li", { "aria-current": "page" }, cur[1])),
      h("button", { type: "button", class: "jump", "aria-label": "Jump to a section or computer", onclick: () => openPalette?.() }, icon("search"), h("span", {}, "Jump to…"), h("kbd", {}, "Ctrl K")),
      h("div", { class: "top-r" }, orgs,
        h("span", { class: "who", title: "Signed in as" }, h("span", { class: "avatar", "aria-hidden": "true" }, (who || "?").slice(0, 1).toUpperCase()),
          h("span", { class: "who-t" }, `${who} · ${app.tenant.role}`)),
        themes,
        h("button", { type: "button", class: "ghost", "aria-label": "Refresh data", onclick: () => { app.data.invalidate(); draw(); } }, icon("refresh"), h("span", { class: "btn-l" }, "Refresh")),
        h("button", { type: "button", class: "ghost", onclick: async () => { try { await logout(); } catch { /* cookie is cleared by the server anyway */ } location.hash = ""; start(); } }, icon("signout"), h("span", { class: "btn-l" }, "Sign out"))));
    return { cur, route };
  }

  let seq = 0;
  async function draw() {
    const n = ++seq;
    const { cur, route } = chrome();
    document.querySelectorAll?.("dialog.drawer, dialog.palette").forEach((x) => { x.close?.(); x.remove?.(); });
    document.title = `${cur[1]} · Obuntu Enterprise Center`;
    clear(main, h("div", { class: "loading", role: "status" }, h("span", { class: "spin", "aria-hidden": "true" }), "Loading…"));
    try {
      const mod = await cur[2]();
      if (!app.tenant.rings) { const t = await app.data.tenant(); app.tenant.rings = t.rings; }
      pending = [];
      const el = await mod.view(app, route[1]);
      if (n !== seq) return;
      clear(main, h("header", { class: "ph" }, h("div", { class: "ph-t" }, h("span", { class: "ph-ic" }, icon(cur[0])), h("div", {}, h("h1", {}, mod.title), mod.subtitle ? h("p", {}, mod.subtitle) : null)),
        pending.length ? h("div", { class: "ph-a" }, pending) : null), h("div", { class: "page" }, el));
      document.activeElement?.blur?.();
    } catch (e) {
      if (n !== seq) return;
      if (e.status === 401) return start();
      clear(main, h("header", { class: "ph" }, h("div", { class: "ph-t" }, h("h1", {}, cur[1]))), h("div", { class: "page" }, banner(e.message || "Something went wrong.", "bad")));
    }
  }
  clear(root, h("a", { class: "skip", href: "#main" }, "Skip to content"), h("div", { class: "shell" }, side, scrim, h("div", { class: "work" }, top, main)));
  drawNow = draw;
  draw();
}

/** Ctrl+K / "/" palette: sections, policy tabs and computers by name. */
async function palette(app) {
  if (document.querySelectorAll?.("dialog.palette").length) return;
  const q = h("input", { type: "search", placeholder: "Jump to a section or computer…", "aria-label": "Search sections and computers", autocomplete: "off", spellcheck: "false" });
  const list = h("ul", { class: "pal-list", role: "listbox", "aria-label": "Results" });
  const dlg = h("dialog", { class: "palette", "aria-label": "Jump to" }, h("div", { class: "pal-in" }, icon("search"), q, h("kbd", {}, "Esc")), list);
  const close = () => { dlg.close?.(); dlg.remove?.(); };
  dlg.addEventListener("cancel", close);
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); });
  const items = [
    ...NAV.map(([id, label]) => ({ label, hint: groupOf(id), icon: id, go: id })),
    { label: "Permissions per group", hint: "Policy & governance", icon: "policy", go: "policy/groups" },
    { label: "Published policies", hint: "Policy & governance", icon: "policy", go: "policy/history" },
  ];
  let devs = [], sel = 0, shown = [];
  const draw = () => {
    const n = q.value.trim().toLowerCase();
    shown = [...items, ...devs].filter((x) => !n || `${x.label} ${x.hint}`.toLowerCase().includes(n)).slice(0, 12);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    clear(list, shown.length ? shown.map((x, i) => h("li", { role: "option", "aria-selected": String(i === sel) },
      h("button", { type: "button", onclick: () => { close(); app.go(x.go); } }, icon(x.icon), h("span", { class: "pal-l" }, x.label), h("span", { class: "pal-h" }, x.hint)))) : h("li", { class: "pal-none" }, "No matches"));
  };
  q.addEventListener("input", () => { sel = 0; draw(); });
  q.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); sel = Math.min(sel + 1, shown.length - 1); draw(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); sel = Math.max(sel - 1, 0); draw(); }
    else if (e.key === "Enter" && shown[sel]) { e.preventDefault(); close(); app.go(shown[sel].go); }
  });
  draw();
  document.body.appendChild(dlg);
  (dlg.showModal ? dlg.showModal() : dlg.setAttribute("open", ""));
  q.focus?.();
  if (app.can("devices.read")) {
    try {
      devs = (await app.data.devices()).map((d) => ({ label: d.hostname, hint: `${d.status === "active" ? "Computer" : "Removed"} · ${d.ring}`, icon: "devices", go: "devices/" + d.id }));
      draw();
    } catch { /* sections still work */ }
  }
}

applyTheme(theme());
start();
