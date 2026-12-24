// Editor for variables: rows, or pasting a whole .env file.
import { h, clear, icon, btn } from "../dom.js";
import { input } from "./deploy-ui.js";

export function parseEnv(text) {
  const out = [];
  const re = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\n]*))/gm;
  for (const m of text.matchAll(re)) out.push({ name: m[1], value: m[2] !== undefined ? m[2].replace(/\\n/g, "\n").replace(/\\(["\\$])/g, "$1") : m[3] !== undefined ? m[3] : m[4].replace(/\s+#.*$/, "").trim(), secret: /(PASS|SECRET|TOKEN|KEY|PRIVATE|CREDENTIAL)/i.test(m[1]) });
  return out;
}
export function varEditor(start, { others = [], disabled } = {}) {
  let rows = start.map((v) => ({ ...v, kept: v.value === null }));
  const el = h("div", { class: "vars" });
  const refs = others.filter((r) => r.kind === "database");
  const draw = () => {
    clear(el, rows.length ? h("div", { class: "var-list" }, rows.map((r, i) => {
      const n = input({ value: r.name, placeholder: "NAME", "aria-label": "Variable name", disabled, oninput: () => { r.name = n.value; } });
      const v = h("input", { type: r.secret ? "password" : "text", autocomplete: "new-password", spellcheck: "false", value: r.value ?? "", placeholder: r.kept ? "Hidden. Type to replace it" : "Value", "aria-label": `Value of ${r.name || "the variable"}`, disabled, oninput: () => { r.value = v.value; r.kept = false; } });
      const lock = btn("", () => { if (r.kept) return; r.secret = !r.secret; draw(); }, { cls: "ghost ic-only" + (r.secret ? " on" : ""), icon: "lock", title: r.kept ? "Stored as a secret. Type a new value to change that" : r.secret ? "Secret: hidden after saving. Click to make it visible" : "Visible. Click to make it a secret", aria: r.secret ? "Make visible" : "Make secret", disabled });
      const bld = h("input", { type: "checkbox", checked: !!r.build, disabled, onchange: () => { r.build = bld.checked; } });
      return h("div", { class: "var" }, n, v, lock, h("label", { class: "bld", title: "Also available while the app is being built" }, bld, "Build"), btn("", () => { rows.splice(i, 1); draw(); }, { cls: "ghost ic-only", icon: "close", aria: `Remove ${r.name || "variable"}`, disabled }));
    })) : h("p", { class: "muted" }, "None yet. Variables hold settings such as addresses and keys, outside your code."),
    disabled ? null : h("div", { class: "row" }, btn("Add variable", () => { rows.push({ name: "", value: "", secret: false }); draw(); el.querySelectorAll?.(".var input")?.[(rows.length - 1) * 3]?.focus?.(); }, { icon: "plus" }),
      btn("Paste .env", paste, {}), refs.map((r) => rows.some((x) => x.value?.includes(`{{${r.slug}.URL}}`)) ? null : btn(`Use ${r.name}`, () => { rows.push({ name: rows.some((x) => x.name === "DATABASE_URL") ? r.slug.replace(/-/g, "_").toUpperCase() + "_URL" : r.config.template === "valkey" ? "REDIS_URL" : "DATABASE_URL", value: `{{${r.slug}.URL}}`, secret: false }); draw(); }, { icon: "link", title: `Adds the address and password of ${r.name}` }))));
  };
  function paste() {
    const t = h("textarea", { rows: 8, placeholder: "NAME=value\nOTHER=\"another value\"", "aria-label": "Contents of a .env file" });
    clear(el, t, h("p", { class: "hint" }, "Names with PASSWORD, SECRET, TOKEN or KEY are stored as secrets. Existing names are replaced."), h("div", { class: "row" }, btn("Add these", () => { for (const v of parseEnv(t.value)) { rows = rows.filter((x) => x.name !== v.name); rows.push(v); } draw(); }, { cls: "primary" }), btn("Cancel", draw)));
    t.focus?.();
  }
  draw();
  return { el, value: () => rows.filter((r) => r.name.trim() || r.value).map((r) => ({ name: r.name.trim(), value: r.kept ? null : r.value ?? "", secret: !!r.secret, build: !!r.build })) };
}
