import { h, field, table, pill, stat, ts, toast, confirmTyped, banner, plural, empty, groupsOf, card, drawer, icon, btn, tag, copyBtn } from "../dom.js";
import { api } from "../api.js";
import { buildEditor } from "../policy-editor.js";
import { settingsOf } from "../data.js";
export const title = "Policy & permissions";
export const subtitle = "Author, plan and publish signed policy. Computers apply the newest policy that targets them.";

export async function view(app, arg) {
  const tab = arg === "groups" || arg === "history" ? arg : "edit";
  const tabs = h("div", { class: "tabs", role: "tablist", "aria-label": "Policy views" }, [["edit", "Policy studio", "policy"], ["groups", "Permissions per group", "users"], ["history", "Published policies", "archive"]]
    .map(([id, t, ic]) => h("button", { type: "button", role: "tab", "aria-selected": String(id === tab), onclick: () => app.go("policy" + (id === "edit" ? "" : "/" + id)) }, icon(ic), t)));
  const body = tab === "groups" ? await groupsTab(app) : tab === "history" ? await historyTab(app) : await editTab(app);
  return h("div", { class: "stack-y" }, tabs, body);
}

const fmt = (v) => (v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

async function editTab(app, preset = {}) {
  const canPublish = app.can("policy.publish");
  const [sections, devs, synced, polList] = await Promise.all([
    app.data.schema(),
    app.can("devices.read") ? app.data.devices() : [],
    app.can("devices.read") ? app.data.groups().catch(() => []) : [],
    !preset.settings && app.can("policy.read") ? app.data.policies() : [],
  ]);
  const groupNames = [...new Set([...groupsOf(devs).keys(), ...synced.map((g) => g.name)])].sort();
  const want = new URLSearchParams(location.hash.split("?")[1] || "");
  const presetGroup = preset.group || want.get("group") || "";
  let initial = preset.settings || {}, base = null;
  if (!preset.settings && app.can("policy.read")) {
    const key = (x) => JSON.stringify([...x].sort());
    const aud = presetGroup ? [`group:${presetGroup}`] : [];
    base = polList.find((p) => key(p.targets) === key(aud)) || null;
    if (base) initial = settingsOf((await app.data.bundle(base.serial)).doc);
  }
  const ed = buildEditor(sections, initial);
  const kind = h("select", { "aria-label": "Who gets this policy" }, [["all", "Every computer"], ["group", "A group"], ["host", "Computers by name"]].map(([v, x]) => h("option", { value: v, selected: v === (presetGroup ? "group" : "all") }, x)));
  const grp = h("select", { "aria-label": "Group" }, groupNames.length ? groupNames.map((g) => h("option", { value: g, selected: g === presetGroup }, g)) : h("option", { value: "" }, "No groups yet"));
  const host = h("input", { type: "text", placeholder: "lab-*", "aria-label": "Name pattern" });
  const ttl = h("input", { type: "number", min: 1, max: 90, value: 30, "aria-label": "Valid for days" });
  const desc = h("input", { type: "text", maxlength: 200, placeholder: "What is this change?", "aria-label": "Description" });
  const grpF = field("Group", grp), hostF = field("Name pattern", host, "* and ? work");
  const showAud = () => { grpF.hidden = kind.value !== "group"; hostF.hidden = kind.value !== "host"; };
  kind.addEventListener("change", showAud); showAud();
  const targets = () => kind.value === "group" ? (grp.value ? [`group:${grp.value}`] : []) : kind.value === "host" ? (host.value.trim() ? [`host:${host.value.trim()}`] : []) : [];
  const payload = () => ({ settings: ed.settings(), targets: targets(), ttl_days: Number(ttl.value), description: desc.value });
  const sig = h("textarea", { "aria-label": "Signature (minisign)", placeholder: "Paste the .minisig text", spellcheck: "false" });

  const plan = async () => {
    let p, r;
    try { p = payload(); r = await api("POST", "/console/api/policy/plan", p); } catch (e) { return toast(e.message, true); }
    const byo = r.signing_mode === "byo";
    const pub = btn("Publish signed policy", async () => {
      if (byo && !sig.value.trim()) return toast("Paste the signature first", true);
      if (!(await confirmTyped({ title: "Publish this policy?", danger: false, action: "Publish", word: "",
        body: h("div", {}, h("p", {}, `${plural(r.matched_devices, "computer")} will receive serial ${r.next_serial}, ${byo ? "signed by your key" : "signed by this service"}.`),
          h("p", { class: "hint" }, `Valid until ${new Date(r.expires).toLocaleDateString()}. Each ring gets it after its delay.`)) }))) return;
      try {
        const res = await api("POST", "/v1/policy", byo ? { bundle: r.bundle_to_sign, signature: sig.value } : p);
        app.data.invalidate(); toast(`Published serial ${res.serial}`); app.go("policy/history");
      } catch (e) { toast(e.message, true); }
    }, { cls: "primary", icon: "sign", disabled: !r.valid });
    const diff = r.diff.length ? h("div", { class: "diff", role: "region", "aria-label": "Changes" }, r.diff.map((d) => h("div", { class: "diff-sec" },
      h("div", { class: "diff-h" }, h("code", {}, `[${d.section}]`), pill(d.change, d.change === "removed" ? "bad" : d.change === "added" ? "ok" : "info")),
      d.keys.map((k) => [k.from !== undefined ? h("div", { class: "dl del" }, h("span", { class: "dm" }, "-"), `${k.key} = ${fmt(k.from)}`) : null,
        k.to !== undefined ? h("div", { class: "dl add" }, h("span", { class: "dm" }, "+"), `${k.key} = ${fmt(k.to)}`) : null,
        k.from === undefined && k.to === undefined ? h("div", { class: "dl" }, h("span", { class: "dm" }, "~"), k.key) : null])))) : empty("No setting changes.");
    drawer({ label: "Plan and diff", title: h("div", {}, h("h2", {}, "Plan & diff"), h("div", { class: "sub mono" }, `serial ${r.next_serial} · ${r.base_serial ? `vs ${r.base_serial}` : "first for this audience"}`)),
      body: h("div", { class: "stack-y" },
        h("div", { class: "insp-sum" },
          h("div", {}, h("span", { class: "lbl" }, "Reaches"), h("b", { class: "mono" }, `${r.matched_devices}/${r.total_devices}`)),
          h("div", {}, h("span", { class: "lbl" }, "Signing"), pill(byo ? "Your key" : "This service", byo ? "warn" : "ok")),
          h("div", {}, h("span", { class: "lbl" }, "Result"), stat(r.valid ? "Valid" : "Has errors", r.valid ? "ok" : "bad"))),
        r.errors.map((m) => banner(m, "bad")), r.warnings.map((m) => banner(m, "warn")),
        diff,
        r.rings.length ? h("div", {}, h("div", { class: "nav-cat" }, "Staged rollout"), h("ol", { class: "pipe compact" }, r.rings.map((g) => h("li", {}, h("b", {}, g.ring), h("span", { class: "sub" }, `${plural(g.devices, "computer")} · ${g.delay_hours ? `after ${g.delay_hours} h` : "immediately"}`))))) : null,
        r.bundle_to_sign ? h("div", { class: "stack-y" }, h("p", {}, "This organisation signs its own policies. Sign this exact text with ", h("code", {}, "minisign -S -l"), ", then paste the signature."),
          h("div", { class: "cmd" }, h("div", { class: "cmd-h" }, h("span", {}, "Bundle to sign"), copyBtn(r.bundle_to_sign)), h("pre", {}, r.bundle_to_sign)), sig) : null,
        canPublish ? h("div", { class: "row end" }, pub) : null) });
  };
  if (canPublish) app.actions(btn("Plan & diff", plan, { cls: "primary", icon: "sign" }));
  return h("div", { class: "stack-y" }, canPublish ? null : banner("Your role can read policies but not publish them.", "warn"),
    h("section", { class: "card target" },
      h("div", { class: "target-l" }, h("span", { class: "lbl" }, "Editing"), base ? h("span", {}, "Based on ", tag(`serial ${base.serial}`), " ", h("span", { class: "sub" }, `published ${new Date(base.created_at).toLocaleDateString()}`)) : h("span", { class: "sub" }, "New policy for this audience")),
      h("div", { class: "form-row" }, field("Audience", kind), grpF, hostF, field("Valid for (days)", ttl), field("Change description", desc))),
    h("p", { class: "hint" }, "A computer uses the newest policy that targets it, as a whole; it is not merged with older ones. Switch a section on to include it."),
    ed.el);
}

async function groupsTab(app) {
  const [devs, synced, pols] = await Promise.all([
    app.can("devices.read") ? app.data.devices() : [],
    app.can("devices.read") ? app.data.groups().catch(() => []) : [],
    app.can("policy.read") ? app.data.policies() : [],
  ]);
  const gs = groupsOf(devs.filter((d) => d.status === "active"));
  for (const g of synced) if (!gs.has(g.name)) gs.set(g.name, []);
  const rows = [...gs.entries()].map(([g, ds]) => ({ g, n: ds.length, pol: pols.find((p) => p.targets.includes(`group:${g}`)) })).sort((a, b) => a.g.localeCompare(b.g));
  return card("Permissions per group", { icon: "users", count: rows.length, flush: !!rows.length, sub: "A group's policy applies to its computers instead of the all-computers policy." },
    table([{ head: "Group", cell: (r) => h("strong", {}, r.g), sort: (r) => r.g }, { head: "Computers", cell: (r) => r.n, num: true, sort: (r) => r.n },
      { head: "Its policy", cell: (r) => r.pol ? h("span", {}, tag(`serial ${r.pol.serial}`), " ", ts(r.pol.created_at)) : pill("Uses the all-computers policy") },
      { head: "", cls: "act", cell: (r) => app.can("policy.publish") ? h("a", { class: "btn sm", href: `#/policy?group=${encodeURIComponent(r.g)}` }, r.pol ? "Edit" : "Create", icon("chevron")) : null }],
    rows, { label: "Groups", empty: "No groups yet. Give computers a group in Users & groups." }));
}

async function historyTab(app) {
  if (!app.can("policy.read")) return banner("Your role cannot read published policies.", "warn");
  const list = await app.data.policies();
  const open = async (p) => {
    try {
      const b = await app.data.bundle(p.serial);
      drawer({ label: `Policy serial ${p.serial}`, title: h("div", {}, h("h2", {}, `Serial ${p.serial}`), h("div", { class: "sub" }, p.targets.join(", ") || "Every computer")),
        body: h("div", { class: "stack-y" },
          h("div", { class: "cmd" }, h("div", { class: "cmd-h" }, h("span", {}, "Signed bundle"), copyBtn(JSON.stringify(b.doc, null, 2))), h("pre", {}, JSON.stringify(b.doc, null, 2))),
          h("div", { class: "cmd" }, h("div", { class: "cmd-h" }, h("span", {}, "Minisign signature"), copyBtn(String(b.signature))), h("pre", {}, String(b.signature)))) });
    } catch (e) { toast(e.message, true); }
  };
  return card("Published policies", { icon: "archive", count: list.length, flush: !!list.length, sub: "Every bundle is signed; select one to inspect it and its signature." },
    table([{ head: "Serial", cell: (p) => tag(String(p.serial)), sort: (p) => p.serial }, { head: "Audience", cell: (p) => p.targets.length ? h("span", { class: "tags" }, p.targets.map((x) => h("span", { class: "gtag" }, x))) : "Every computer" },
      { head: "Description", cell: (p) => h("span", { class: "sub" }, p.description || "-") },
      { head: "Published", cell: (p) => ts(p.created_at), sort: (p) => p.created_at }, { head: "By", cell: (p) => p.created_by },
      { head: "Valid until", cell: (p) => h("span", { class: "mono" }, new Date(p.expires).toLocaleDateString()) },
      { head: "", cls: "act", cell: (p) => btn("Inspect", () => open(p), { cls: "sm ghost" }) }],
    list, { label: "Published policies", empty: "Nothing published yet.", onRow: open }));
}
