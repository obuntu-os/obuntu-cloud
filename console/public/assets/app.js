// Obuntu Cloud console: shell, sign-in, routing. No framework, no external requests.
import { h, clear, banner, field, icon } from "./dom.js";
import { api, boot, directoryLogin, passwordLogin, signupCompany, acceptInvite, logout, setTenant } from "./api.js";
import { makeData } from "./data.js";

export const NAV = [
  ["home", "Home", () => import("./views/home.js")],
  ["projects", "Projects", () => import("./views/projects.js")],
  ["servers", "Servers", () => import("./views/servers.js")],
  ["devices", "Computers", () => import("./views/devices.js")],
  ["policy", "Rules", () => import("./views/policy.js")],
  ["updates", "Updates", () => import("./views/updates.js")],
  ["compliance", "Security report", () => import("./views/compliance.js")],
  ["support", "Lock or wipe", () => import("./views/support.js")],
  ["users", "People", () => import("./views/users.js")],
  ["diagnostics", "Activity", () => import("./views/diagnostics.js")],
  ["platform", "All organisations", () => import("./views/platform.js?v=5")],
];
/** Pages without a menu entry of their own: [id, menu entry it belongs to, loader]. */
export const HIDDEN = [
  ["new", "projects", () => import("./views/create.js")],
  ["app", "projects", () => import("./views/resource.js")],
  ["join", "devices", () => import("./views/join.js")],
];
/** Menu groups in order. Every NAV id appears exactly once. */
export const GROUPS = [
  ["", ["home", "projects", "servers"]],
  ["Computers", ["devices", "policy", "updates", "compliance", "support"]],
  ["Organisation", ["users", "diagnostics"]],
  ["Platform", ["platform"]],
];
const groupOf = (id) => (GROUPS.find(([, ids]) => ids.includes(id)) || GROUPS[0])[0];
const navItem = (id) => { const x = HIDDEN.find((n) => n[0] === id); return x ? [NAV.find((n) => n[0] === x[1])[0], NAV.find((n) => n[0] === x[1])[1], x[2]] : NAV.find((n) => n[0] === id); };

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
  const invMatch = /^#\/?invite\/([A-Za-z0-9_-]{20,80})$/.exec(location.hash || "");
  const err = h("div", { class: "auth-err", "aria-live": "polite" });

  const u = h("input", { type: "text", autocomplete: "username", required: true, "aria-label": "User name", spellcheck: "false" });
  const p = h("input", { type: "password", autocomplete: "current-password", required: true, "aria-label": "Password" });
  const submit = h("button", { type: "submit", class: (login.oidc ? "" : "primary ") + "block" }, "Sign in with " + (dir?.realm || "the directory"), icon("arrow"));
  const dirForm = h("form", { onsubmit: async (e) => {
    e.preventDefault(); clear(err); submit.disabled = true;
    try { await directoryLogin(u.value.trim(), p.value); p.value = ""; start(); }
    catch (x) { p.value = ""; clear(err, banner(x.status === 429 ? x.message : "That name or password was not accepted.", "bad")); }
    finally { submit.disabled = false; }
  } }, field("User name", u), field("Password", p), submit);

  const em = h("input", { type: "email", autocomplete: "email", required: true, placeholder: "you@company.com", "aria-label": "Work e-mail" });
  const pw = h("input", { type: "password", autocomplete: "current-password", required: true, "aria-label": "Account password" });
  const pwBtn = h("button", { type: "submit", class: (login.oidc || dir ? "" : "primary ") + "block" }, "Sign in with e-mail", icon("arrow"));
  const pwForm = h("form", { onsubmit: async (e) => {
    e.preventDefault(); clear(err); pwBtn.disabled = true;
    try { await passwordLogin(em.value.trim(), pw.value); pw.value = ""; start(); }
    catch (x) { pw.value = ""; clear(err, banner(x.status === 401 ? "That e-mail or password is not right." : x.status ? x.message : "Obuntu Cloud can't be reached. Is it still running?", "bad")); }
    finally { pwBtn.disabled = false; }
  } }, field("Work e-mail", em), field("Password", pw), h("label", { class: "show-pw" }, h("input", { type: "checkbox", onchange: (e) => { pw.type = e.target.checked ? "text" : "password"; } }), "Show password"), pwBtn);

  const co = h("input", { type: "text", required: true, maxlength: 80, placeholder: "Acme Ltd", "aria-label": "Company name" });
  const sem = h("input", { type: "email", autocomplete: "email", required: true, placeholder: "owner@company.com", "aria-label": "Owner e-mail" });
  const spw = h("input", { type: "password", autocomplete: "new-password", required: true, minlength: 10, placeholder: "At least 10 characters", "aria-label": "New password" });
  const jur = h("select", { "aria-label": "Data residency" }, [["global", "Global (nearest edge)"], ["uk", "United Kingdom"], ["eu", "European Union"], ["us", "United States"]].map(([v, l]) => h("option", { value: v }, l)));
  const sBtn = h("button", { type: "submit", class: "primary block" }, "Create company workspace", icon("arrow"));
  const signupForm = h("form", { onsubmit: async (e) => {
    e.preventDefault(); clear(err); sBtn.disabled = true;
    try { await signupCompany({ company: co.value.trim(), email: sem.value.trim(), password: spw.value, jurisdiction: jur.value }); spw.value = ""; location.hash = "#/home"; start(); }
    catch (x) { spw.value = ""; clear(err, banner(x.message || "Could not create workspace.", "bad")); }
    finally { sBtn.disabled = false; }
  } }, field("Company name", co), field("Work e-mail", sem), field("Password", spw, "10+ characters"), field("Data residency", jur), sBtn);

  const invPw = h("input", { type: "password", autocomplete: "new-password", required: true, minlength: 10, placeholder: "Choose or confirm password", "aria-label": "Invite password" });
  const invBtn = h("button", { type: "submit", class: "primary block" }, "Accept invitation", icon("arrow"));
  const invForm = invMatch ? h("form", { onsubmit: async (e) => {
    e.preventDefault(); clear(err); invBtn.disabled = true;
    try { await acceptInvite({ token: invMatch[1], password: invPw.value }); invPw.value = ""; location.hash = "#/home"; start(); }
    catch (x) { invPw.value = ""; clear(err, banner(x.message || "Invitation could not be accepted.", "bad")); }
    finally { invBtn.disabled = false; }
  } }, field("Password", invPw, "New accounts: at least 10 characters. Existing accounts: enter your current password."), invBtn) : null;

  let mode = invMatch ? "invite" : "signin";
  const body = h("div", {});
  const drawBody = () => {
    clear(err);
    if (mode === "invite" && invForm) return clear(body, invForm, err);
    if (mode === "signup") return clear(body, signupForm, err);
    clear(body,
      login.oidc ? h("a", { class: "btn primary block", href: "/console/auth/login" }, icon("link"), "Continue with " + login.oidc.name) : null,
      login.oidc && (dir || login.password) ? h("div", { class: "or" }, h("span", {}, dir ? "or with the directory" : "or with e-mail")) : null,
      dir ? dirForm : login.password ? pwForm : null,
      err,
      !login.oidc && !dir && !login.password ? banner("No sign-in method is configured. See docs/OBUNTU-CLOUD.md.", "warn") : null);
  };
  const modeTabs = !invMatch && login.signup ? h("div", { class: "tabs", role: "tablist" },
    [["signin", "Sign in"], ["signup", "Create company"]].map(([id, label]) => {
      const b = h("button", { type: "button", role: "tab", "aria-selected": String(mode === id), onclick: () => {
        mode = id;
        for (const el of modeTabs.querySelectorAll('[role="tab"]')) el.setAttribute("aria-selected", String(el === b));
        drawBody();
      } }, label);
      return b;
    })) : null;
  drawBody();

  clear(root, h("main", { id: "main", class: "auth" },
    h("section", { class: "auth-panel" },
      h("div", { class: "auth-card" },
        brand("Cloud"),
        h("h1", {}, invMatch ? "Choose your password" : "Sign in"),
        h("p", { class: "muted" }, invMatch ? "Then you're in." : login.signup ? "Or make an account for your organisation." : "Ask your administrator for an invitation if you don't have an account."),
        note ? banner(note, "bad") : null,
        modeTabs,
        body))));
}

async function start() {
  let s;
  try { s = await boot(); } catch (e) { return signin({}, e.status === 403 ? e.message : "The service is not reachable. Try again in a minute."); }
  if (s.login) return signin(s.login, new URLSearchParams(location.search).get("error") ? "Sign-in was refused." : null);
  let pending = [];
  const app = { session: s, data: makeData(), tenant: null, go: (r) => { location.hash = "#/" + r; }, refresh: () => draw(),
    can: (c) => !!app.tenant?.caps?.[c], actions: (...k) => { pending = k; },
    /** Title, line below it, way back and state of the page now being drawn; call again to change them. */
    head: (o) => { headNow = { ...headNow, ...o }; drawHead?.(); },
    /** Run fn every ms while this page is open and visible. It stops when fn returns false. */
    live: (fn, ms) => {
      const mine = seq; let first = ms < 2000, fails = 0;
      const step = async () => {
        if (mine !== seq) return;
        if (!document.hidden || first) {
          first = false;
          try { if ((await fn()) === false) return; fails = 0; }
          catch (e) { if (e.status === 401) { if (mine === seq) start(); return; } if (e.status === 404 || e.status === 403) return; fails++; }
        }
        if (mine === seq) timers.add(setTimeout(step, ms * Math.min(8, 1 + fails)));
      };
      timers.add(setTimeout(step, first ? 0 : ms));
    } };
  let headNow = {}, drawHead = null, seq = 0;
  const timers = new Set();
  const pick = (id) => { const m = s.memberships.find((x) => x.tenant_id === id) || s.memberships[0]; app.tenant = { ...m }; setTenant(m.tenant_id); app.data.invalidate(); };
  pick(s.memberships[0].tenant_id);
  const main = h("main", { id: "main", class: "main", tabindex: "-1" });
  const side = h("nav", { class: "side", "aria-label": "Sections", id: "side" });
  const scrim = h("div", { class: "scrim", "aria-hidden": "true", onclick: () => side.classList.remove("open") });
  const top = h("header", { class: "top" });
  const who = s.actor.email || s.actor.id;

  openPalette = () => palette(app);

  const themeSeg = () => h("div", { class: "seg theme", role: "group", "aria-label": "Colours" }, THEMES.map(([t, label, ic]) =>
    h("button", { type: "button", class: "ic-only", "aria-pressed": String(t === theme()), "aria-label": `Colours: ${label}`, title: label, onclick: () => { applyTheme(t); chrome(); } }, icon(ic))));
  if (app.can("devices.read")) app.data.devices().then((d) => { app.fleet = d.length; chrome(); }, () => {});
  function chrome() {
    const route = (location.hash.replace(/^#\/?/, "").split("?")[0] || "home").split("/");
    const cur = navItem(route[0]) || NAV[0];
    clear(side,
      h("div", { class: "side-head" }, h("a", { class: "brand", href: "#/home" }, brand("Cloud"))),
      h("div", { class: "side-nav" }, GROUPS.filter(([cat]) => cat !== "Platform" || s.actor.platform_admin && s.server?.saas_mode).map(([cat, ids]) => [
        cat ? h("div", { class: "nav-cat" }, cat) : null,
        h("ul", { class: "nav-group" }, ids.filter((id) => cat !== "Computers" || id === "devices" || id === cur[0] || app.fleet !== 0).map((id) => { const [, label] = navItem(id); return h("li", {},
          h("a", { href: "#/" + id, "aria-current": id === cur[0] ? "page" : null, onclick: () => side.classList.remove("open") }, icon(id), h("span", {}, label))); })),
      ])),
      h("div", { class: "side-foot" }, h("div", { class: "me" }, h("b", {}, app.tenant.name || "Organisation"), h("span", { class: "sub" }, `${who} · ${app.tenant.role}`)),
        h("div", { class: "row" }, themeSeg(), h("span", { class: "spacer" }), h("button", { type: "button", class: "ghost sm", onclick: async () => { try { await logout(); } catch { /* cookie is cleared by the server anyway */ } location.hash = ""; seq++; start(); } }, "Sign out"))));
    const orgs = s.memberships.length > 1 ? h("select", { class: "org-sel", "aria-label": "Organisation", onchange: (e) => { pick(e.target.value); draw(); } },
      s.memberships.map((m) => h("option", { value: m.tenant_id, selected: m.tenant_id === app.tenant.tenant_id }, m.name || m.tenant_id))) : null;
    clear(top,
      h("button", { type: "button", class: "ghost ic-only menu-btn", "aria-controls": "side", "aria-label": "Menu", onclick: () => side.classList.toggle("open") }, icon("menu")),
      h("button", { type: "button", class: "jump", "aria-label": "Search apps, computers and pages", onclick: () => openPalette?.() }, icon("search"), h("span", {}, "Search"), h("kbd", {}, "Ctrl K")),
      h("div", { class: "top-r" }, orgs));
    return { cur, route };
  }

  async function draw() {
    const n = ++seq;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    const { cur, route } = chrome();
    document.querySelectorAll?.("dialog").forEach((x) => { x.close?.(); x.remove?.(); });
    drawHead = null; headNow = {}; pending = [];
    main.className = "main busy";                                     // the old page stays until the new one is ready
    const slow = setTimeout(() => { if (n === seq) clear(main, h("div", { class: "loading", role: "status" }, h("span", { class: "spin", "aria-hidden": "true" }), "Loading…")); }, main.textContent ? 700 : 100);
    try {
      const mod = await cur[2]();
      if (!app.tenant.rings) { const t = await app.data.tenant(); app.tenant.rings = t.rings; }
      if (n !== seq) return;
      const el = await mod.view(app, ...route.slice(1).filter(Boolean));
      if (n !== seq) return;
      const head = h("header", { class: "ph" }), acts = pending;
      drawHead = () => {
        const t = headNow.title || mod.title, sub = headNow.sub !== undefined ? headNow.sub : headNow.title ? null : mod.subtitle;
        document.title = `${t} · Obuntu Cloud`;
        clear(head, h("div", { class: "ph-t" }, headNow.back ? h("a", { class: "back", href: "#/" + headNow.back[0] }, icon("back"), headNow.back[1]) : null,
          h("div", { class: "row" }, h("h1", {}, t), headNow.state || null), sub ? h("p", {}, sub) : null), acts.length ? h("div", { class: "ph-a" }, acts) : null);
      };
      drawHead();
      clear(main, head, h("div", { class: "page" }, el));
      if (last !== location.hash) { last = location.hash; globalThis.scrollTo?.(0, 0); }
    } catch (e) {
      if (n !== seq) return;
      if (e.status === 401) return start();
      clear(main, h("header", { class: "ph" }, h("div", { class: "ph-t" }, h("h1", {}, cur[1]))), h("div", { class: "page" }, banner(e.message || "Something went wrong.", "bad")));
    } finally { clearTimeout(slow); if (n === seq) main.className = "main"; }
  }
  let last = "";
  clear(root, h("a", { class: "skip", href: "#main" }, "Skip to content"), h("div", { class: "shell" }, side, scrim, h("div", { class: "work" }, top, main)));
  drawNow = draw;
  draw();
}

/** Ctrl+K / "/" palette: sections, policy tabs and computers by name. */
async function palette(app) {
  if (document.querySelectorAll?.("dialog.palette").length) return;
  const q = h("input", { type: "search", placeholder: "Search apps, computers and pages", "aria-label": "Search apps, computers and pages", autocomplete: "off", spellcheck: "false" });
  const list = h("ul", { class: "pal-list", role: "listbox", "aria-label": "Results" });
  const dlg = h("dialog", { class: "palette", "aria-label": "Jump to" }, h("div", { class: "pal-in" }, icon("search"), q, h("kbd", {}, "Esc")), list);
  const close = () => { dlg.close?.(); dlg.remove?.(); };
  dlg.addEventListener("cancel", close);
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); });
  const items = [
    ...NAV.map(([id, label]) => ({ label, hint: groupOf(id) || "Page", icon: id, go: id })),
    { label: "Add a computer", hint: "Computers", icon: "join", go: "join" },
    { label: "Permissions per group", hint: "Rules", icon: "policy", go: "policy/groups" },
    { label: "Published policies", hint: "Rules", icon: "policy", go: "policy/history" },
  ];
  if (!app.session.actor.platform_admin || !app.session.server?.saas_mode) items.splice(items.findIndex((x) => x.go === "platform"), 1);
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
  if (app.can("deploy.read")) {
    try {
      const d = await api("GET", "/v1/deploy");
      devs = [...d.resources.map((r) => ({ label: r.name, hint: d.projects.find((p) => p.id === r.project_id)?.name || "App", icon: "apps", go: "app/" + r.id })),
        ...d.projects.map((p) => ({ label: p.name, hint: "Project", icon: "projects", go: "projects/" + p.id })), ...d.servers.map((x) => ({ label: x.name, hint: "Server", icon: "servers", go: "servers/" + x.id }))];
      draw();
    } catch { /* pages still work */ }
  }
  if (app.can("devices.read")) {
    try {
      const more = (await app.data.devices()).map((d) => ({ label: d.hostname, hint: `${d.status === "active" ? "Computer" : "Removed"} · ${d.ring}`, icon: "devices", go: "devices/" + d.id }));
      devs = [...devs, ...more];
      draw();
    } catch { /* sections still work */ }
  }
}

applyTheme(theme());
start();
