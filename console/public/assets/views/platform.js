// Platform Super-Admin console: manage all tenants, plan/limit overrides, consent-gated support, and payment providers.
import { h, clear, banner, pill, card, table, field, icon } from "../dom.js";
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

  const rows = (tenantsRes.tenants || []).map((t) => {
    const planSel = h("select", { "aria-label": `Plan for ${t.name}` },
      ["free", "pro", "enterprise"].map((p) => h("option", { value: p, selected: t.plan === p }, p)));
    const limitIn = h("input", { type: "number", min: 0, max: 1000000, value: t.seat_limit ?? "", placeholder: "Unlimited", "aria-label": `Device limit for ${t.name}` });
    const saveBtn = h("button", { type: "button", class: "ghost", onclick: async () => {
      saveBtn.disabled = true; clear(msg);
      try {
        const seat_limit = limitIn.value.trim() === "" ? null : Number(limitIn.value);
        await api("PATCH", `/v1/platform/tenants/${encodeURIComponent(t.id)}`, { plan: planSel.value, seat_limit });
        clear(msg, banner(`Updated ${t.name} to ${planSel.value} (${seat_limit ?? "unlimited"} devices).`, "ok"));
      } catch (e) { clear(msg, banner(e.message || "Update failed.", "bad")); }
      finally { saveBtn.disabled = false; }
    } }, "Save");

    const supBtn = h("button", { type: "button", class: "ghost", onclick: async () => {
      supBtn.disabled = true; clear(msg); clear(diagBox);
      try {
        const d = await api("GET", `/v1/platform/tenants/${encodeURIComponent(t.id)}/support`);
        clear(diagBox, card(`Support diagnostics · ${d.name}`,
          h("p", { class: "muted" }, `Consent grant active until ${d.grant_until}. Showing ${d.devices.length} device(s).`),
          table(["Device ID", "Ring", "Status", "Key", "Identity"],
            d.devices.map((x) => [x.id, x.ring, x.status, x.key_type, x.identity_mode]))));
      } catch (e) { clear(msg, banner(e.message || "Support consent not granted by tenant owner.", "warn")); }
      finally { supBtn.disabled = false; }
    } }, "Support");

    return [
      h("div", {}, h("b", {}, t.name), h("div", { class: "muted" }, t.id)),
      planSel,
      h("div", { class: "row" }, `${t.device_count ?? 0} / `, limitIn),
      `${t.checkins ?? 0} check-ins · ${t.webhook_deliveries ?? 0} webhooks`,
      t.suspended_at ? pill("Suspended", "bad") : pill("Active", "ok"),
      h("div", { class: "row" }, saveBtn, supBtn),
    ];
  });

  const p = billingRes.providers || {};
  const providerRows = [p.stripe, p.paddle].filter(Boolean).map((pr) => [
    h("b", {}, pr.name),
    pr.configured ? pill("Connected", "ok") : pill("Not configured", "warn"),
    pr.has_webhook ? pill("Verified", "ok") : pill("Missing secret", "warn"),
    pr.has_prices ? pill("Configured", "ok") : pill("Missing price IDs", "warn"),
    h("code", {}, pr.webhook_path),
  ]);

  return h("div", { class: "stack" },
    msg,
    card("All organisations & usage",
      h("p", { class: "muted" }, `Free tier allowance: first ${billingRes.free_device_allowance ?? 5} devices free per organisation. Override any tenant's plan or device limit below.`),
      rows.length
        ? table(["Organisation", "Plan", "Devices / Limit", "Monthly usage", "Status", "Actions"], rows)
        : h("p", { class: "muted" }, "No organisations found.")),
    diagBox,
    card("Payment & billing providers (Cards, Apple Pay, Google Pay, SEPA — no PayPal)",
      h("p", { class: "muted" }, "Connect Stripe (direct card processing) or Paddle (Merchant of Record — handles global VAT/sales tax automatically). Set secrets via wrangler secret put and redeploy."),
      table(["Provider", "API Key", "Webhook Secret", "Price IDs", "Webhook Endpoint"], providerRows),
      h("pre", { class: "code" },
        "# Stripe (direct cards + SEPA + Apple/Google Pay):\n" +
        "wrangler secret put STRIPE_SECRET_KEY\n" +
        "wrangler secret put STRIPE_WEBHOOK_SECRET\n" +
        "wrangler secret put STRIPE_PRICE_PRO\n" +
        "wrangler secret put STRIPE_PRICE_ENTERPRISE\n\n" +
        "# Or Paddle (Merchant of Record — global tax handled automatically):\n" +
        "wrangler secret put PADDLE_API_KEY\n" +
        "wrangler secret put PADDLE_WEBHOOK_SECRET\n" +
        "wrangler secret put PADDLE_PRICE_PRO\n" +
        "wrangler secret put PADDLE_PRICE_ENTERPRISE")));
}
