# Obuntu Cloud

**Optional, open-source device management and Enterprise Center web console for [Obuntu](https://github.com/obuntu-os/obuntu).**

Obuntu works 100% standalone without any cloud account or service. This repository holds the optional management server for organisations that want to manage a fleet of Obuntu PCs either:

- **Hosted on Cloudflare Workers + D1** (`wrangler.toml`, `src/worker.ts`, `console/public/`), or
- **Self-hosted** alongside an Obuntu Directory / Samba AD server (`selfhost/`, SQLite, hardened systemd unit, `obuntu-console-setup`).

## What it provides

- **One-time device enrolment** (`obuntu-enterprise join --cloud …`) with per-device keys and zero personal data in check-ins.
- **Signed organisation policy** (including `[permissions]` role/group rules) — organisations can hold their own offline signing key.
- **Enterprise Center web console** (`console/public/`): all 11 sections (Overview, Devices & inventory, Users & groups, Join/Leave, Policy & permissions, Compliance, Updates, Network & access, Remote support, Apps, Diagnostics) in Obuntu's look, plain HTML/CSS/JS with strict CSP and zero external CDNs.
- **Cyber Essentials Plus compliance evidence export**, audit log, remote lock, wipe request (typed confirmation), and server-enforced admin roles (`owner`, `admin`, `helpdesk`, `auditor`).
- **Admin sign-in** via OIDC (PKCE), Cloudflare Access, or directory bind (self-hosted).

## Testing locally

Requires Node.js 22+ (with built-in `--experimental-sqlite` and test runner; zero runtime npm dependencies required for tests):

```bash
npm test
```

## Documentation

See [docs/OBUNTU-CLOUD.md](docs/OBUNTU-CLOUD.md) for architecture, security model, self-hosting instructions, and Cloudflare deployment steps.

## Licence

MIT — see [LICENSE](LICENSE).
