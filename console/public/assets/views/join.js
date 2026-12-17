import { h, field, table, pill, when, toast, confirmTyped, banner, clear } from "../dom.js";
import { api } from "../api.js";
export const title = "Join / Leave";
export async function view(app) {
  const [t, devs] = await Promise.all([app.data.tenant(), app.can("devices.read") ? app.data.devices() : []]);
  const out = h("div", {});
  const result = h("div", {});
  if (app.can("joincode.create")) {
    const ring = h("select", {}, Object.keys(t.rings).map((r) => h("option", { value: r }, r)));
    const groups = h("input", { type: "text", placeholder: "finance, laptops" });
    const mins = h("input", { type: "number", min: 1, max: 1440, value: 60 });
    const reqTpm = h("input", { type: "checkbox", "aria-label": "Require TPM 2.0 hardware key" });
    const go = h("button", { type: "button", class: "primary", onclick: async () => {
      try {
        const r = await api("POST", "/v1/join-codes", { ring: ring.value, ttl_minutes: Number(mins.value), groups: groups.value.split(",").map((x) => x.trim()).filter(Boolean), require_tpm: reqTpm.checked });
        app.data.invalidate();
        const cmd = `obuntu-enterprise join --cloud ${app.session.server.origin} --code ${r.code} --fingerprint ${t.fingerprint}${r.require_tpm ? " --tpm" : ""}`;
        clear(result, banner("This code is shown once and works for one computer.", "warn"), h("p", {}, "Code: ", h("code", { class: "mono" }, r.code), r.require_tpm ? " " : "", r.require_tpm ? pill("TPM 2.0 required", "info") : null),
          h("p", {}, "On the computer: open Setup → Security → Organisation → Join Obuntu Cloud, or run:"), h("pre", {}, cmd),
          h("p", { class: "hint" }, `Valid until ${new Date(r.expires_at).toLocaleString()}`));
      } catch (e) { toast(e.message, true); }
    } }, "Create a join code");
    out.append(h("div", { class: "card" }, h("h2", {}, "Add a computer"), h("p", { class: "muted" }, "Create a one-time code, then enter it on the computer you want to manage. Directory-joined Obuntu PCs can also enrol for Cloud inventory, compliance and remote support."),
      h("div", { class: "row" }, field("Update ring", ring), field("Groups", groups, "separate with commas"), field("Valid for (minutes)", mins), h("label", { class: "check" }, reqTpm, " Require TPM 2.0 key")), go, result));
  }
  const JUR = [["global", "Global (nearest edge)"], ["eu", "European Union (weur)"], ["uk", "United Kingdom (weur)"], ["us", "United States (enam)"], ["fedramp", "US FedRAMP (enam)"]];
  const jurLabel = (j) => (JUR.find((x) => x[0] === j) || [j, j || "global"])[1];
  const jurSel = h("select", { "aria-label": "Data residency" }, JUR.map(([v, label]) => h("option", { value: v, selected: v === (t.jurisdiction || "global") }, label)));
  out.append(h("div", { class: "card" }, h("h2", {}, "Organisation key & data residency"),
    h("p", { class: "muted" }, "Every computer pins this key when it joins. Give people the fingerprint separately so a wrong address can never make a computer trust the wrong organisation."),
    h("dl", { class: "kv" }, h("dt", {}, "Name"), h("dd", {}, t.name), h("dt", {}, "Fingerprint"), h("dd", {}, h("code", {}, t.fingerprint)),
      h("dt", {}, "Signing"), h("dd", {}, t.signing_mode === "service" ? "Signed by this service" : "Signed by you (bring-your-own key)"),
      h("dt", {}, "Database isolation"), h("dd", {}, pill(t.isolation === "dedicated" ? `Dedicated (${t.db_binding})` : "Shared (tenant-isolated)", t.isolation === "dedicated" ? "ok" : "info")),
      h("dt", {}, "Jurisdiction"), h("dd", {}, app.can("tenant.manage") ? jurSel : pill(jurLabel(t.jurisdiction)))),
    app.can("tenant.manage") ? h("button", { type: "button", onclick: async () => {
      try { await api("PATCH", "/v1/tenant", { jurisdiction: jurSel.value }); app.data.invalidate(); toast("Jurisdiction saved"); app.refresh(); } catch (e) { toast(e.message, true); }
    } }, "Save jurisdiction") : null));
  if (app.can("devices.read")) {
    const act = devs.filter((d) => d.status === "active");
    out.append(h("div", { class: "card" }, h("h2", {}, "Computers"), h("p", { class: "muted" }, "Removing a computer stops it receiving policy; its next request is refused and it shows “removed by an administrator”. Policy already applied stays until it leaves."),
      table([{ head: "Computer", cell: (d) => h("a", { href: `#/devices/${d.id}` }, d.hostname), sort: (d) => d.hostname },
        { head: "Joined", cell: (d) => when(d.enrolled_at), sort: (d) => d.enrolled_at },
        { head: "Status", cell: (d) => pill(d.status === "active" ? "Joined" : "Removed", d.status === "active" ? "ok" : "") },
        { head: "", cell: (d) => d.status === "active" && app.can("device.revoke") ? h("button", { type: "button", class: "danger", onclick: async () => {
          if (!(await confirmTyped({ title: `Remove ${d.hostname}?`, body: h("p", {}, "It will stop receiving policy and can only come back with a new join code."), word: d.hostname, action: "Remove computer" }))) return;
          try { await api("DELETE", `/v1/devices/${d.id}`); app.data.invalidate(); toast(`${d.hostname} was removed`); app.refresh(); } catch (e) { toast(e.message, true); }
        } }, "Remove…") : null }], act.concat(devs.filter((d) => d.status !== "active")), { label: "Computers", empty: "No computers have joined yet." })));
  }
  return out;
}
