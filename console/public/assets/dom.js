// Tiny DOM helpers. Text is always inserted as text nodes (never HTML strings), and no inline styles or
// handlers are used, so the strict CSP (script-src 'self'; style-src 'self') holds.
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "vars") for (const [n, x] of Object.entries(v)) el.style.setProperty(n, String(x));
    else if (k === "value" || k === "checked" || k === "disabled" || k === "selected" || k === "hidden") el[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  add(el, kids);
  return el;
}
function add(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false) continue;
    el.appendChild(typeof k === "object" ? k : document.createTextNode(String(k)));
  }
}
export const clear = (el, ...kids) => { el.replaceChildren(); add(el, kids); return el; };

// SVG nodes are built as elements too (attributes only, never markup). Falls back to createElement where the
// namespaced constructor is missing (the test DOM stand-in).
const NS = "http://www.w3.org/2000/svg";
const mk = (tag) => (document.createElementNS ? document.createElementNS(NS, tag) : document.createElement(tag));
export function svg(tag, attrs, ...kids) {
  const el = mk(tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== undefined && v !== null && v !== false) el.setAttribute(k, String(v));
  add(el, kids);
  return el;
}

// 16x16 geometric icons, 1.5px stroke. Each is a list of [tag, attributes].
const P = (d) => ["path", { d }];
const ICONS = {
  home: [P("M2.25 7.25 8 2.25l5.75 5v6a.75.75 0 0 1-.75.75H9.75v-4h-3.5v4H3a.75.75 0 0 1-.75-.75Z")],
  projects: [P("M1.75 4.25a1 1 0 0 1 1-1h3.4l1.6 1.75h5.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1Z")],
  servers: [["rect", { x: 2, y: 2.25, width: 12, height: 5, rx: 1.25 }], ["rect", { x: 2, y: 8.75, width: 12, height: 5, rx: 1.25 }], P("M4.75 4.75h.01M4.75 11.25h.01M8 4.75h3.25M8 11.25h3.25")],
  back: [P("M10 3.75 5.75 8 10 12.25")],
  overview: [P("M1.75 8.5h2.5l2-5 3.5 9 2-4h2.5")],
  platform: [["rect", { x: 2, y: 2, width: 12, height: 4.5, rx: 1 }], ["rect", { x: 2, y: 9.5, width: 12, height: 4.5, rx: 1 }], P("M5 4.25h.01M5 11.75h.01")],
  devices: [["rect", { x: 1.75, y: 2.25, width: 12.5, height: 8.75, rx: 1.5 }], P("M5.5 13.75h5M8 11v2.75")],
  users: [["circle", { cx: 6, cy: 5.25, r: 2.5 }], P("M1.75 13.5c.55-2.3 2.15-3.5 4.25-3.5s3.7 1.2 4.25 3.5M10.5 2.9a2.4 2.4 0 0 1 0 4.7M12.1 10.2c1.05.5 1.8 1.6 2.15 3.3")],
  join: [P("M9.5 2.25h3a1.25 1.25 0 0 1 1.25 1.25v9a1.25 1.25 0 0 1-1.25 1.25h-3M2.25 8h7.5M7 5.25 9.75 8 7 10.75")],
  policy: [P("M2.25 4.5h6.25M11.75 4.5h2M2.25 11.5h2M7.5 11.5h6.25"), ["circle", { cx: 10.1, cy: 4.5, r: 1.6 }], ["circle", { cx: 5.9, cy: 11.5, r: 1.6 }]],
  network: [["circle", { cx: 8, cy: 8, r: 6.25 }], P("M1.75 8h12.5M8 1.75c1.65 1.8 2.5 3.9 2.5 6.25s-.85 4.45-2.5 6.25C6.35 12.45 5.5 10.35 5.5 8S6.35 3.55 8 1.75Z")],
  apps: [["rect", { x: 2.25, y: 2.25, width: 4.5, height: 4.5, rx: 1 }], ["rect", { x: 9.25, y: 2.25, width: 4.5, height: 4.5, rx: 1 }], ["rect", { x: 2.25, y: 9.25, width: 4.5, height: 4.5, rx: 1 }], P("M11.5 9.25v4.5M9.25 11.5h4.5")],
  updates: [P("M8 2.25v7.5M4.75 6.5 8 9.75l3.25-3.25M2.75 13.25h10.5")],
  diagnostics: [P("M2.25 12.25a5.75 5.75 0 1 1 11.5 0M8 12.25l2.75-3.5M4.25 7.5l.9.6M11.75 7.5l-.9.6M8 4.75v1")],
  compliance: [P("M8 1.75 13.25 3.6v4.15c0 3.05-2.2 5.45-5.25 6.5-3.05-1.05-5.25-3.45-5.25-6.5V3.6ZM5.75 8l1.5 1.5 3-3")],
  support: [["circle", { cx: 8, cy: 8, r: 6.25 }], ["circle", { cx: 8, cy: 8, r: 2.5 }], P("M3.6 3.6l2.65 2.65M9.75 9.75l2.65 2.65M12.4 3.6 9.75 6.25M6.25 9.75 3.6 12.4")],
  search: [["circle", { cx: 7, cy: 7, r: 4.5 }], P("m10.4 10.4 3.35 3.35")],
  refresh: [P("M2.75 8a5.25 5.25 0 0 1 9.2-3.45M12.5 2.25V5H9.75M13.25 8a5.25 5.25 0 0 1-9.2 3.45M3.5 13.75V11h2.75")],
  menu: [P("M2.5 4.25h11M2.5 8h11M2.5 11.75h11")],
  sun: [["circle", { cx: 8, cy: 8, r: 2.75 }], P("M8 1.5v1.25M8 13.25v1.25M1.5 8h1.25M13.25 8h1.25M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9")],
  moon: [P("M13.25 9.6A5.5 5.5 0 0 1 6.4 2.75a5.5 5.5 0 1 0 6.85 6.85Z")],
  system: [["rect", { x: 1.75, y: 2.75, width: 12.5, height: 8.5, rx: 1.25 }], P("M5.5 13.75h5M8 2.75v8.5")],
  signout: [P("M6.25 2.25H3.5A1.25 1.25 0 0 0 2.25 3.5v9a1.25 1.25 0 0 0 1.25 1.25h2.75M10.5 5l3 3-3 3M13.5 8H6.5")],
  close: [P("M4 4l8 8M12 4l-8 8")],
  copy: [["rect", { x: 5.25, y: 5.25, width: 8.5, height: 8.5, rx: 1.25 }], P("M10.75 5.25V3.5a1.25 1.25 0 0 0-1.25-1.25h-6A1.25 1.25 0 0 0 2.25 3.5v6a1.25 1.25 0 0 0 1.25 1.25h1.75")],
  download: [P("M8 2.25v8M4.75 7.25 8 10.5l3.25-3.25M2.75 13.5h10.5")],
  chevron: [P("M6 3.75 10.25 8 6 12.25")],
  plus: [P("M8 3v10M3 8h10")],
  lock: [["rect", { x: 3, y: 7, width: 10, height: 7, rx: 1.5 }], P("M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2")],
  wipe: [P("M2.75 4.25h10.5M6.25 4.25v-1.5h3.5v1.5M4.25 4.25l.6 8.95a1.1 1.1 0 0 0 1.1 1.05h4.1a1.1 1.1 0 0 0 1.1-1.05l.6-8.95")],
  key: [["circle", { cx: 5, cy: 11, r: 2.75 }], P("M7 9l6.25-6.25M11 5l1.75 1.75")],
  chip: [["rect", { x: 4, y: 4, width: 8, height: 8, rx: 1.25 }], P("M6 1.75V4M10 1.75V4M6 12v2.25M10 12v2.25M1.75 6H4M1.75 10H4M12 6h2.25M12 10h2.25")],
  org: [P("M2.75 14V3.25a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1V14M9.75 6.25h2.5a1 1 0 0 1 1 1V14M1.75 14h12.5M5 5h2M5 8h2M5 11h2")],
  pause: [P("M5.5 3.5v9M10.5 3.5v9")],
  play: [P("M5 3.25v9.5L12.5 8Z")],
  promote: [P("M3 3.5 7.5 8 3 12.5M8.5 3.5 13 8l-4.5 4.5")],
  arrow: [P("M3 8h10M9 4l4 4-4 4")],
  check: [P("M3.25 8.5 6.5 11.5l6.25-6.75")],
  alert: [P("M8 2 14.25 13.25H1.75ZM8 6.5v3M8 11.25v.1")],
  terminal: [["rect", { x: 1.75, y: 2.75, width: 12.5, height: 10.5, rx: 1.5 }], P("M4.5 6l2 2-2 2M8.5 10h3")],
  send: [P("M14 2 7 9M14 2 9.5 14 7 9 2 6.5Z")],
  archive: [["rect", { x: 1.75, y: 2.75, width: 12.5, height: 3, rx: .75 }], P("M2.75 5.75v7.5h10.5v-7.5M6.25 8.75h3.5")],
  sign: [P("M2.25 13.75h11.5M3.5 10.5l7.25-7.25 2 2-7.25 7.25H3.5Z")],
  layers: [P("M8 2 14.25 5.25 8 8.5 1.75 5.25ZM1.75 8 8 11.25 14.25 8M1.75 10.75 8 14l6.25-3.25")],
  link: [P("M6.75 9.25a2.75 2.75 0 0 0 3.9 0l2.1-2.1a2.75 2.75 0 0 0-3.9-3.9l-.75.75M9.25 6.75a2.75 2.75 0 0 0-3.9 0l-2.1 2.1a2.75 2.75 0 0 0 3.9 3.9l.75-.75")],
};
export function icon(name, cls) {
  return svg("svg", { viewBox: "0 0 16 16", width: 16, height: 16, fill: "none", stroke: "currentColor", "stroke-width": 1.5,
    "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false", class: "ic" + (cls ? " " + cls : "") },
  (ICONS[name] || ICONS.chevron).map(([t, a]) => svg(t, a)));
}

export function pill(text, kind) { return h("span", { class: "pill" + (kind ? " " + kind : "") }, text); }
/** A pill with a leading status dot. */
export function stat(text, kind) { return h("span", { class: "pill dot" + (kind ? " " + kind : "") }, text); }
export const dot = (kind, label) => h("span", { class: "sdot" + (kind ? " " + kind : ""), role: label ? "img" : null, "aria-label": label || null, "aria-hidden": label ? null : "true" });
/** Monospaced identifier chip (IDs, serials, digests). */
export const tag = (text, title) => h("code", { class: "tag", title: title || null }, text);
export function bar(pct, bad) { return h("div", { class: "bar" + (bad ? " bad" : ""), role: "img", "aria-label": `${Math.round(pct)} percent` }, h("i", { vars: { "--v": Math.max(0, Math.min(100, pct)) } })); }
export const empty = (t) => h("div", { class: "empty" }, t);
export function banner(text, kind) {
  return h("div", { class: "banner " + (kind || ""), role: kind === "bad" ? "alert" : "status" },
    icon(kind === "ok" ? "check" : kind === "bad" || kind === "warn" ? "alert" : "compliance"), h("div", {}, text));
}
export const btn = (label, onclick, o = {}) => h("button", { type: "button", class: o.cls || null, onclick, disabled: o.disabled, title: o.title || null, "aria-label": o.aria || null },
  o.icon ? icon(o.icon) : null, label);

/** Section surface: header (title, optional subtitle and actions) over a body. `flush` drops the body padding (tables). */
export function card(title, o, ...body) {
  o = o || {};
  return h("section", { class: "card" + (o.cls ? " " + o.cls : "") },
    title ? h("header", { class: "card-h" }, h("div", { class: "card-t" }, o.icon ? icon(o.icon) : null, h("h2", {}, title), o.count != null ? h("span", { class: "count" }, String(o.count)) : null),
      o.sub ? h("p", { class: "card-s" }, o.sub) : null, o.actions ? h("div", { class: "card-a" }, o.actions) : null) : null,
    h("div", { class: "card-b" + (o.flush ? " flush" : "") }, body));
}

/** Executive metric: label, large tabular value, optional note, progress, and tone. */
export function metric(label, value, o = {}) {
  return h("div", { class: "metric" + (o.kind ? " " + o.kind : "") },
    h("div", { class: "metric-l" }, o.icon ? icon(o.icon) : null, label),
    h("div", { class: "metric-v" }, String(value), o.unit ? h("small", {}, o.unit) : null),
    o.pct != null ? bar(o.pct, o.bad) : null,
    o.note ? h("div", { class: "metric-n" }, o.note) : null);
}

/** Segmented control. options: [[value, label]]. Calls onpick(value). */
export function seg(options, value, onpick, label) {
  let cur = value;
  const wrap = h("div", { class: "seg", role: "group", "aria-label": label || null });
  const draw = () => clear(wrap, options.map(([v, t]) => h("button", { type: "button", "aria-pressed": String(v === cur), onclick: () => { cur = v; draw(); onpick(v); } }, t)));
  draw();
  return wrap;
}

/** Switch: a checkbox drawn as a toggle, with a visible label. */
export function toggle(input, label, hint) {
  input.classList?.add?.("sw");
  return h("label", { class: "switch" }, input, h("span", { class: "switch-t" }, h("span", {}, label), hint ? h("span", { class: "hint" }, hint) : null));
}

export function copyBtn(text, label = "Copy") {
  const b = h("button", { type: "button", class: "ghost sm", "aria-label": `${label} to clipboard` }, icon("copy"), label);
  b.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(text); toast("Copied to the clipboard"); } catch { toast("Copy failed: select the text and copy it", true); }
  });
  return b;
}

export function when(iso) {
  if (!iso) return "never";
  const d = new Date(iso), s = (Date.now() - d.getTime()) / 1000;
  if (s < 0) return d.toLocaleString();
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return d.toLocaleDateString() + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
/** A timestamp in tabular mono, with the full date as its title. */
export const ts = (iso) => h("time", { class: "ts", datetime: iso || null, title: iso ? new Date(iso).toLocaleString() : null }, when(iso));

let toastTimer;
export function toast(msg, bad) {
  document.querySelectorAll?.(".toast").forEach((t) => t.remove());
  const t = h("div", { class: "toast" + (bad ? " bad" : ""), role: bad ? "alert" : "status" }, icon(bad ? "alert" : "check"), h("span", {}, msg));
  document.body.appendChild(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove?.(), bad ? 9000 : 4500);
}

/**
 * A table from columns [{head, cell(row), num?, sort?, cls?}] and rows; click-to-sort on columns with `sort`.
 * o.onRow(row) makes rows open something on click / Enter (clicks on links and controls inside are left alone).
 */
export function table(cols, rows, o = {}) {
  if (!rows.length) return empty(o.empty || "Nothing to show.");
  const state = { by: o.sortBy ?? null, dir: 1 };
  const body = h("tbody");
  const head = h("tr");
  const limit = o.limit ?? 500;
  const rowOf = (r) => {
    const tr = h("tr", { class: o.onRow ? "click" : null, tabindex: o.onRow ? "0" : null }, cols.map((c) => h("td", { class: [c.num ? "num" : "", c.cls || ""].join(" ").trim() || null }, c.cell(r))));
    if (o.onRow) {
      tr.addEventListener("click", (e) => { if (e.target?.closest?.("a,button,input,select,label,textarea")) return; o.onRow(r); });
      tr.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target === tr) o.onRow(r); });
    }
    return tr;
  };
  const draw = () => {
    const col = cols.find((c) => c.head === state.by);
    const list = col?.sort ? [...rows].sort((a, b) => (col.sort(a) > col.sort(b) ? 1 : col.sort(a) < col.sort(b) ? -1 : 0) * state.dir) : rows;
    clear(body, list.slice(0, limit).map(rowOf));
    clear(head, cols.map((c) => h("th", { scope: "col", class: c.num ? "num" : null, "aria-sort": state.by === c.head ? (state.dir > 0 ? "ascending" : "descending") : "none" },
      c.sort ? h("button", { type: "button", onclick: () => { state.dir = state.by === c.head ? -state.dir : 1; state.by = c.head; draw(); } }, c.head, h("span", { class: "sort", "aria-hidden": "true" }, state.by === c.head ? (state.dir > 0 ? "↑" : "↓") : "↕")) : c.head)));
  };
  draw();
  const wrap = h("div", { class: "tw" + (o.dense ? " dense" : "") }, h("table", { "aria-label": o.label || "" }, h("thead", {}, head), body));
  return rows.length > limit ? h("div", {}, wrap, h("p", { class: "hint pad" }, `Showing the first ${limit} of ${rows.length}. Narrow the search.`)) : wrap;
}

export function field(label, input, hint) {
  return h("label", { class: "f" }, h("span", { class: "f-l" }, label), input, hint ? h("span", { class: "hint" }, hint) : null);
}

/** Definition list from [[term, value]] pairs. */
export const kv = (pairs) => h("dl", { class: "kv" }, pairs.filter(Boolean).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));

/** Dialog that makes the person type a word (usually the computer's name) before a risky action. */
export function confirmTyped({ title, body, word, action, danger = true }) {
  return new Promise((resolve) => {
    const input = h("input", { type: "text", autocomplete: "off", spellcheck: "false", "aria-label": `Type ${word} to confirm` });
    const go = h("button", { type: "button", class: "primary" + (danger ? " danger solid" : ""), disabled: true }, action);
    const dlg = h("dialog", { class: "modal", "aria-labelledby": "dlg-t" },
      h("header", { class: "modal-h" }, h("span", { class: "modal-i" + (danger ? " bad" : "") }, icon(danger ? "alert" : "sign")), h("h2", { id: "dlg-t" }, title)),
      h("div", { class: "modal-b" }, body,
        word ? h("p", { class: "confirm-w" }, "Type ", h("code", {}, word), " to confirm") : null, word ? input : null),
      h("footer", { class: "modal-f" }, h("button", { type: "button", onclick: () => close(false) }, "Cancel"), go));
    const close = (v) => { dlg.close?.(); dlg.remove?.(); resolve(v); };
    input.addEventListener("input", () => { go.disabled = input.value !== word; });
    if (!word) go.disabled = false;
    go.addEventListener("click", () => close(true));
    dlg.addEventListener("cancel", () => close(false));
    document.body.appendChild(dlg);
    (dlg.showModal ? dlg.showModal() : dlg.setAttribute("open", ""));
    (word ? input : go).focus?.();
  });
}

/** Slide-over panel from the right edge (a modal dialog, so focus stays inside and Esc closes it). */
export function drawer({ title, sub, actions, body, label }) {
  document.querySelectorAll?.("dialog.drawer").forEach((d) => { d.close?.(); d.remove?.(); });
  const dlg = h("dialog", { class: "drawer", "aria-label": label || null });
  const close = () => { dlg.close?.(); dlg.remove?.(); };
  dlg.addEventListener("cancel", close);
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); });
  clear(dlg, h("header", { class: "drawer-h" }, h("div", { class: "drawer-t" }, title, sub ? h("div", { class: "drawer-s" }, sub) : null),
    h("div", { class: "drawer-a" }, actions, h("button", { type: "button", class: "ghost ic-only", "aria-label": "Close", onclick: close }, icon("close")))),
  h("div", { class: "drawer-b" }, body));
  document.body.appendChild(dlg);
  (dlg.showModal ? dlg.showModal() : dlg.setAttribute("open", ""));
  return { el: dlg, close };
}

export function download(name, type, text) {
  const a = h("a", { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  document.body.appendChild(a); a.click(); a.remove();
}
export const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + "s"}`;
export const groupsOf = (devs) => { const m = new Map(); for (const d of devs) for (const g of d.groups || []) m.set(g, [...(m.get(g) || []), d]); return m; };
export const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);
