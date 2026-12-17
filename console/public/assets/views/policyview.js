// Shared by Network & access and Apps: what the all-computers policy currently says for some sections.
import { h, banner, pill, card, kv, stat, tag } from "../dom.js";
import { currentPolicy, settingsOf } from "../data.js";
const show = (x) => typeof x === "boolean" ? stat(x ? "On" : "Off", x ? "ok" : "")
  : Array.isArray(x) ? (x.length ? h("span", { class: "tags" }, x.map((v) => h("span", { class: "gtag" }, typeof v === "object" ? JSON.stringify(v) : String(v)))) : h("span", { class: "sub" }, "empty"))
  : typeof x === "object" && x !== null ? h("code", { class: "tag wrap" }, JSON.stringify(x)) : h("span", { class: "mono" }, String(x));
export async function sectionsCard(app, ids) {
  if (!app.can("policy.read")) return banner("Your role cannot read policies.", "warn");
  const cur = await currentPolicy(app.data);
  const schema = await app.data.schema();
  const s = cur ? settingsOf(cur.doc) : {};
  return h("div", { class: "stack-y" },
    h("div", { class: "src-line" }, cur ? h("span", {}, "From ", tag(`serial ${cur.serial}`), " · the all-computers policy") : h("span", {}, "No all-computers policy published yet."),
      app.can("policy.publish") ? h("a", { class: "btn sm", href: "#/policy" }, "Open Policy studio") : null),
    h("div", { class: "grid-cards" }, ids.map((id) => {
      const sec = schema.find((x) => x.id === id), v = s[id];
      return card(sec?.label || id, { sub: sec?.hint || "", actions: v ? stat("Enforced", "ok") : pill("Not set") },
        v && Object.keys(v).length ? kv(Object.entries(v).map(([k, x]) => [sec?.fields.find((f) => f.key === k)?.label || k, show(x)])) : h("p", { class: "sub" }, "Computers keep their own setting."));
    })));
}
