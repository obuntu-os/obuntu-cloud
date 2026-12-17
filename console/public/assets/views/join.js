import { h, field, table, pill, stat, ts, toast, confirmTyped, banner, clear, card, kv, toggle, copyBtn, icon, btn, tag } from "../dom.js";
import { api } from "../api.js";
export const title = "Join / Leave";
export const subtitle = "Enrol computers with one-time codes, pin the organisation key, and retire computers.";
const JUR = [["global", "Global (nearest edge)"], ["eu", "European Union (weur)"], ["uk", "United Kingdom (weur)"], ["us", "United States (enam)"], ["fedramp", "US FedRAMP (enam)"]];

export async function view(app) {
  const [t, devs, events] = await Promise.all([app.data.tenant(), app.can("devices.read") ? app.data.devices() : [], app.can("audit.read") ? app.data.audit().catch(() => []) : []]);
  const out = h("div", { class: "stack-y" });
  const top = h("div", { class: "cols" });
  out.append(top);

  if (app.can("joincode.create")) {
    const result = h("div", { class: "mint", "aria-live": "polite" },
      h("div", { class: "mint-empty" }, icon("terminal"), h("p", {}, "Create a code to see the enrolment command for the computer."), h("span", { class: "sub" }, "Codes are shown once and work for one computer.")));
    const ring = h("select", { "aria-label": "Update ring" }, Object.keys(t.rings).map((r) => h("option", { value: r, selected: r === "standard" }, r)));
    const groups = h("input", { type: "text", placeholder: "finance, laptops", "aria-label": "Groups" });
    const mins = h("input", { type: "number", min: 1, max: 1440, value: 60, "aria-label": "Valid for (minutes)" });
    const reqTpm = h("input", { type: "checkbox", "aria-label": "Require TPM 2.0 hardware key" });
    const go = btn("Create a join code", async () => {
      try {
        const r = await api("POST", "/v1/join-codes", { ring: ring.value, ttl_minutes: Number(mins.value), groups: groups.value.split(",").map((x) => x.trim()).filter(Boolean), require_tpm: reqTpm.checked });
        app.data.invalidate();
        const cmd = `obuntu-enterprise join --cloud ${app.session.server.origin} --code ${r.code} --fingerprint ${t.fingerprint}${r.require_tpm ? " --tpm" : ""}`;
        clear(result, h("div", { class: "mint-head" }, h("span", { class: "lbl" }, "One-time code"), h("code", { class: "code-big" }, r.code), r.require_tpm ? pill("TPM 2.0 required", "info") : null, h("span", { class: "spacer" }), copyBtn(r.code, "Copy code")),
          h("div", { class: "cmd" }, h("div", { class: "cmd-h" }, h("span", {}, "Run on the computer"), copyBtn(cmd, "Copy command")), h("pre", {}, h("span", { class: "prompt", "aria-hidden": "true" }, "$ "), cmd)),
          h("p", { class: "sub" }, "Or open Setup → Security → Organisation → Join Obuntu Cloud. ", `Valid until ${new Date(r.expires_at).toLocaleString()}.`),
          banner("This code is shown once and works for one computer.", "warn"));
      } catch (e) { toast(e.message, true); }
    }, { cls: "primary", icon: "plus" });
    top.append(card("Enrolment studio", { icon: "join", sub: "Directory-joined computers can also enrol for Cloud inventory, compliance and remote support." },
      h("div", { class: "form-row" }, field("Update ring", ring), field("Valid for (minutes)", mins)),
      field("Groups", groups, "Separate with commas. Group policy applies at first check-in."),
      toggle(reqTpm, "Require TPM 2.0 hardware key", "Refuse computers whose device key is not hardware-backed."),
      h("div", { class: "row end" }, go)),
    card("Enrolment command", { icon: "terminal" }, result));
  }

  const jurLabel = (j) => (JUR.find((x) => x[0] === j) || [j, j || "global"])[1];
  const jurSel = h("select", { "aria-label": "Data residency" }, JUR.map(([v, label]) => h("option", { value: v, selected: v === (t.jurisdiction || "global") }, label)));
  const keyCard = card("Organisation key & data residency", { icon: "key", sub: "Computers pin this key when they join. Share the fingerprint separately so a wrong address can never make a computer trust the wrong organisation." },
    h("div", { class: "endpoint" }, h("span", { class: "lbl" }, "Fingerprint"), h("code", { class: "mono" }, t.fingerprint), copyBtn(t.fingerprint)),
    kv([["Organisation", t.name],
      ["Signing", t.signing_mode === "service" ? "Signed by this service" : "Signed by you (bring-your-own key)"],
      ["Database", stat(t.isolation === "dedicated" ? `Dedicated (${t.db_binding})` : "Shared, tenant-isolated", t.isolation === "dedicated" ? "ok" : "info")],
      ["Jurisdiction", app.can("tenant.manage") ? h("div", { class: "row" }, jurSel, btn("Save", async () => {
        try { await api("PATCH", "/v1/tenant", { jurisdiction: jurSel.value }); app.data.invalidate(); toast("Jurisdiction saved"); app.refresh(); } catch (e) { toast(e.message, true); }
      }, { cls: "sm" })) : pill(jurLabel(t.jurisdiction))]]));
  if (app.can("joincode.create")) out.append(keyCard); else top.append(keyCard);

  const issued = events.filter((e) => e.action === "joincode.create");
  if (app.can("audit.read")) out.append(card("Join code ledger", { icon: "archive", count: issued.length, flush: !!issued.length, sub: "Codes issued, as recorded in the audit log." },
    table([{ head: "Issued", cell: (e) => ts(e.at), sort: (e) => e.at }, { head: "By", cell: (e) => e.actor }, { head: "Ring & lifetime", cell: (e) => h("span", { class: "mono" }, e.detail || "-") },
      { head: "Hardware", cell: (e) => /tpm2/.test(e.detail || "") ? pill("TPM 2.0 required", "info") : pill("Any key") }], issued, { label: "Issued join codes", empty: "No join codes issued yet.", limit: 50 })));

  if (app.can("devices.read")) {
    const act = devs.filter((d) => d.status === "active");
    out.append(card("Enrolled computers", { icon: "devices", count: act.length, flush: !!devs.length, sub: "Removing a computer stops it receiving policy; its next request is refused. Policy already applied stays until it leaves." },
      table([{ head: "Computer", cell: (d) => h("div", {}, h("a", { class: "host", href: `#/devices/${d.id}` }, d.hostname), h("div", { class: "sub mono" }, d.id.slice(0, 12))), sort: (d) => d.hostname },
        { head: "Joined", cell: (d) => ts(d.enrolled_at), sort: (d) => d.enrolled_at },
        { head: "Key", cell: (d) => tag(d.key_type === "tpm2" ? "tpm2" : "ed25519") },
        { head: "Status", cell: (d) => stat(d.status === "active" ? "Joined" : "Removed", d.status === "active" ? "ok" : "") },
        { head: "", cls: "act", cell: (d) => d.status === "active" && app.can("device.revoke") ? btn("Remove…", async () => {
          if (!(await confirmTyped({ title: `Remove ${d.hostname}?`, body: h("p", {}, "It will stop receiving policy and can only come back with a new join code."), word: d.hostname, action: "Remove computer" }))) return;
          try { await api("DELETE", `/v1/devices/${d.id}`); app.data.invalidate(); toast(`${d.hostname} was removed`); app.refresh(); } catch (e) { toast(e.message, true); }
        }, { cls: "danger sm" }) : null }], act.concat(devs.filter((d) => d.status !== "active")), { label: "Computers", empty: "No computers have joined yet." })));
  }
  return out;
}
