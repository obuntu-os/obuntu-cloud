# Obuntu Cloud

**Optional, open-source device management and Enterprise Center web console for [Obuntu](https://github.com/obuntu-os/obuntu).**

Obuntu works 100% standalone without any cloud account or service. This repository holds the optional management server for organisations that want to manage a fleet of Obuntu PCs either:

- **Hosted on Cloudflare Workers + D1** (`wrangler.toml`, `src/worker.ts`, `console/public/`), or
- **Self-hosted** alongside an Obuntu Directory / Samba AD server (`selfhost/`, SQLite, hardened systemd unit, `obuntu-console-setup`).

## What it provides

- **One-time device enrolment** (`obuntu-enterprise join --cloud …`) with per-device Ed25519 or **TPM 2.0 NIST P-256 attested** hardware keys, downgrade-safe key rotation (`POST /v1/device/rotate-key`), **Directory + Cloud hybrid mode** (`identity_mode: "directory"`), and zero personal data in check-ins.
- **Signed organisation policy** (`[lock]`, `[screen]`, `[usb]`, `[firewall]`, `[apt]`, `[flatpak]`, `[snap]`, `[ai]`, `[voice]`, `[browser]`, `[wifi_8021x]`, and `[permissions]`) — organisations can hold their own offline minisign signing key (`byo`) or let the service sign (`service`), with **health-gated automatic ring promotion** and `pause` / `resume` / `promote_now` rollout controls.
- **Enterprise Center web console** (`console/public/`): all 11 sections (Overview, Devices & inventory, Users & groups, Join/Leave, Policy & permissions, Compliance, Updates, Network & access, Remote support, Apps, Diagnostics) in Obuntu's look, plain HTML/CSS/JS with strict CSP and zero external CDNs.
- **Cyber Essentials Plus compliance evidence export & R2 signed evidence archive** (`EVIDENCE_BUCKET` or SQLite/filesystem fallback) with SHA-256 integrity verification, minisign signatures, WORM retention locks, and scheduled retention pruning.
- **SIEM webhooks & Cloudflare Queues (`EVENTS_QUEUE`)** with HMAC-SHA256 (`X-Obuntu-Signature-256`), SSRF protection, retry semantics, and queued compliance snapshots.
- **Confirmed remote wipe lifecycle & cancellation** (`queued` → `delivered` → `approved_locally` / `declined_locally` / `completed` / `cancelled`) and remote screen lock.
- **Hard tenant isolation & data residency**: shared D1 or **dedicated D1 / SQLite database per tenant** (`db_binding`), jurisdiction routing (`global`, `eu`, `uk`, `us`, `fedramp`), and **`TenantGuard` Durable Object** per-tenant nonces and rate limits.
- **Admin sign-in & SCIM 2.0 provisioning** (`/scim/v2/Users`, `/scim/v2/Groups`): OIDC (PKCE), Cloudflare Access, or directory bind (self-hosted), plus SCIM 2.0 group and console-administrator sync with immediate session revocation on deprovisioning.

## Testing locally

Requires Node.js 22+ (with built-in `--experimental-sqlite` and test runner; zero runtime npm dependencies required for tests):

```bash
npm test
npm run typecheck
npm run build:deb   # builds build/debs/obuntu-console_<version>_all.deb for the obuntu.dev APT repository
```

## Documentation

See [docs/OBUNTU-CLOUD.md](docs/OBUNTU-CLOUD.md) for architecture, security model, self-hosting instructions, and Cloudflare deployment steps.

## Licence

MIT — see [LICENSE](LICENSE).
