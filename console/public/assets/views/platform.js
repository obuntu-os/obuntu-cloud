// Platform Super-Admin console: manage all tenants, plan/limit overrides, consent-gated support, and payment providers.
import { h, clear, banner, pill, card, table, field } from "../dom.js";
import { api } from "../api.js";

export const title = "Platform admin";
export const subtitle = "Global super-admin control over all organisations, device limits, usage metering, and billing providers.";

export async function view(app) {
  if (!app.session?.actor?.platform_admin) {
    return banner("This section is restricted to platform super-administrators.", "warn");
  }

  const [tenantsRes, billingRes] = await Promise.all([
    api("GET", "/v1/platform/tenants"),
    api("GET", "/v1/platform/billing-config"),
  ]);

  const msg = h("div", { "aria-live": "polite" });
  const diagBox = h("div", {});

  const tenantCols = [
    { head: "Organisation", cell: (t) => h("div", {}, h("b", {}, t.name), h("div", { class: "muted" }, t.id)) },
    {
      head: "Plan",
      cell: (t) => {
        t._planSel = h("select", { "aria-label": `Plan for ${t.name}` },
          ["free", "pro", "enterprise"].map((p) => h("option", { value: p, selected: t.plan === p }, p)));
        return t._planSel;
      },
    },
    {
      head: "Devices / Limit",
      cell: (t) => {
        t._limitIn = h("input", { type: "number", min: 0, max: 1000000, value: t.seat_limit ?? "", placeholder: "Unlimited", "aria-label": `Device limit for ${t.name}` });
        return h("div", { class: "row" }, `${t.device_count ?? 0} / `, t._limitIn);
      },
    },
    { head: "Monthly usage", cell: (t) => `${t.checkins ?? 0} check-ins · ${t.webhook_deliveries ?? 0} webhooks` },
    { head: "Status", cell: (t) => (t.suspended_at ? pill("Suspended", "bad") : pill("Active", "ok")) },
    {
      head: "Actions",
      cell: (t) => {
        const saveBtn = h("button", { type: "button", class: "ghost", onclick: async () => {
          saveBtn.disabled = true; clear(msg);
          try {
            const seat_limit = t._limitIn.value.trim() === "" ? null : Number(t._limitIn.value);
            await api("PATCH", `/v1/platform/tenants/${encodeURIComponent(t.id)}`, { plan: t._planSel.value, seat_limit });
            clear(msg, banner(`Updated ${t.name} to ${t._planSel.value} (${seat_limit ?? "unlimited"} devices).`, "ok"));
          } catch (e) { clear(msg, banner(e.message || "Update failed.", "bad")); }
          finally { saveBtn.disabled = false; }
        } }, "Save");

        const supBtn = h("button", { type: "button", class: "ghost", onclick: async () => {
          supBtn.disabled = true; clear(msg); clear(diagBox);
          try {
            const d = await api("GET", `/v1/platform/tenants/${encodeURIComponent(t.id)}/support`);
            clear(diagBox, card(`Support diagnostics · ${d.name}`,
              { sub: `Consent grant active until ${d.grant_until}. Showing ${d.devices.length} device(s).` },
              table([
                { head: "Device ID", cell: (x) => x.id },
                { head: "Ring", cell: (x) => x.ring },
                { head: "Status", cell: (x) => x.status },
                { head: "Key", cell: (x) => x.key_type },
                { head: "Identity", cell: (x) => x.identity_mode },
              ], d.devices, { empty: "No devices enrolled." })));
          } catch (e) { clear(msg, banner(e.message || "Support consent not granted by tenant owner.", "warn")); }
          finally { supBtn.disabled = false; }
        } }, "Support");

        return h("div", { class: "row" }, saveBtn, supBtn);
      },
    },
  ];

  const p = billingRes.providers || {};
  const providers = [p.stripe, p.paddle].filter(Boolean);
  const providerCols = [
    { head: "Provider", cell: (pr) => h("b", {}, pr.name) },
    { head: "API Key", cell: (pr) => (pr.configured ? pill("Connected", "ok") : pill("Not configured", "warn")) },
    { head: "Webhook Secret", cell: (pr) => (pr.has_webhook ? pill("Verified", "ok") : pill("Missing secret", "warn")) },
    { head: "Price IDs", cell: (pr) => (pr.has_prices ? pill("Configured", "ok") : pill("Missing price IDs", "warn")) },
    { head: "Webhook Endpoint", cell: (pr) => h("code", {}, pr.webhook_path) },
  ];

  // Live encrypted cloud billing setup form (saved to D1 wrapped with MASTER_KEY)
  const activeSel = h("select", { "aria-label": "Active payment provider" },
    [["none", "Disabled (manual plans)"], ["stripe", "Stripe (Cards, Apple/Google Pay, SEPA)"], ["paddle", "Paddle (Merchant of Record — global tax)"]]
      .map(([v, l]) => h("option", { value: v, selected: (billingRes.active_provider || "none") === v }, l)));
  const freeIn = h("input", { type: "number", min: 0, max: 10000, value: billingRes.free_device_allowance ?? 5, "aria-label": "Free device allowance" });

  const sKeyIn = h("input", { type: "password", placeholder: p.stripe?.configured ? "Saved (leave blank to keep)" : "sk_live_... or sk_test_...", autocomplete: "off" });
  const sWhIn = h("input", { type: "password", placeholder: p.stripe?.has_webhook ? "Saved (leave blank to keep)" : "whsec_...", autocomplete: "off" });
  const sProIn = h("input", { type: "text", value: p.stripe?.price_pro || "", placeholder: "price_..." });
  const sEntIn = h("input", { type: "text", value: p.stripe?.price_enterprise || "", placeholder: "price_..." });

  const pKeyIn = h("input", { type: "password", placeholder: p.paddle?.configured ? "Saved (leave blank to keep)" : "Paddle API key", autocomplete: "off" });
  const pWhIn = h("input", { type: "password", placeholder: p.paddle?.has_webhook ? "Saved (leave blank to keep)" : "pdl_ntfset_...", autocomplete: "off" });
  const pProIn = h("input", { type: "text", value: p.paddle?.price_pro || "", placeholder: "pri_..." });
  const pEntIn = h("input", { type: "text", value: p.paddle?.price_enterprise || "", placeholder: "pri_..." });

  const billBtn = h("button", { type: "submit", class: "primary" }, "Save billing configuration");
  const billForm = h("form", {
    class: "stack-y",
    onsubmit: async (e) => {
      e.preventDefault();
      billBtn.disabled = true;
      clear(msg);
      try {
        await api("PUT", "/v1/platform/billing-config", {
          active_provider: activeSel.value,
          free_device_allowance: Number(freeIn.value),
          stripe_secret_key: sKeyIn.value.trim() || undefined,
          stripe_webhook_secret: sWhIn.value.trim() || undefined,
          stripe_price_pro: sProIn.value.trim() || undefined,
          stripe_price_enterprise: sEntIn.value.trim() || undefined,
          paddle_api_key: pKeyIn.value.trim() || undefined,
          paddle_webhook_secret: pWhIn.value.trim() || undefined,
          paddle_price_pro: pProIn.value.trim() || undefined,
          paddle_price_enterprise: pEntIn.value.trim() || undefined,
        });
        clear(msg, banner("Billing configuration encrypted and saved.", "ok"));
        app.refresh();
      } catch (err) {
        clear(msg, banner(err.message || "Could not save billing configuration.", "bad"));
      } finally {
        billBtn.disabled = false;
      }
    },
  },
    h("div", { class: "grid2" },
      field("Active payment provider", activeSel),
      field("Free device allowance (per organisation)", freeIn)),
    h("div", { class: "grid2" },
      field("Stripe Secret Key", sKeyIn, "Encrypted at rest with MASTER_KEY"),
      field("Stripe Webhook Secret", sWhIn, "Endpoint: /v1/billing/webhook"),
      field("Stripe Pro Price ID", sProIn),
      field("Stripe Enterprise Price ID", sEntIn)),
    h("div", { class: "grid2" },
      field("Paddle API Key", pKeyIn, "Encrypted at rest with MASTER_KEY"),
      field("Paddle Webhook Secret", pWhIn, "Endpoint: /v1/billing/paddle-webhook"),
      field("Paddle Pro Price ID", pProIn),
      field("Paddle Enterprise Price ID", pEntIn)),
    h("div", { class: "row" }, billBtn));

  return h("div", { class: "stack-y" },
    msg,
    card("All organisations & usage",
      { sub: `Free tier allowance: first ${billingRes.free_device_allowance ?? 5} devices free per organisation. Override any tenant's plan or device limit below.` },
      table(tenantCols, tenantsRes.tenants || [], { empty: "No organisations found." })),
    diagBox,
    card("Payment & billing providers (Cards, Apple Pay, Google Pay, SEPA — no PayPal)",
      { sub: "Configure Stripe or Paddle directly here — all keys are AES-256-GCM encrypted at rest with MASTER_KEY and never returned to the browser." },
      table(providerCols, providers, { empty: "No providers configured." }),
      billForm));
}
