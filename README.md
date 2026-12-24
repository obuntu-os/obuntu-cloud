# Obuntu Cloud

**Run your apps on your own servers, and look after your Obuntu computers. Optional: [Obuntu](https://github.com/obuntu-os/obuntu) works fully without it.**

Host it yourself (`selfhost/`, SQLite, one service) or on Cloudflare Workers + D1 (`wrangler.toml`).

## Apps on your own servers

- **Any Ubuntu computer becomes a server with one command.** A small program (`console/public/agent/obuntu-deployd`) connects outwards. Cloud holds no SSH keys and the server needs no open management port.
- **Deploy from Git, a container image, a database or a ready-made app.** Dockerfiles, Node.js, Python, Go and plain websites are recognised. PostgreSQL, MariaDB, Valkey (Redis) and MongoDB. Uptime Kuma, Grafana, WordPress, Umami, n8n, Forgejo, Vaultwarden and Memos.
- **Compose files**, with the safe set only: ready images, variables and named volumes. Anything that reaches outside a container is refused, with the reason.
- **A message** in Discord, Slack or ntfy (or a signed HTTPS message) when a deployment or backup fails.
- **Projects with environments** such as production and staging. Apps in one environment reach each other by name; `{{database.URL}}` in a variable always holds the right address and password.
- **A new version goes online only once it answers.** If it doesn't, the previous one stays or comes back. Any earlier version can be brought back with one click.
- **Web addresses with HTTPS**, live logs, a **terminal in the browser** inside any running container, variables and secrets (encrypted, every look is recorded), automatic backups with **off-site S3-compatible copies** (Cloudflare R2, Backblaze B2, AWS S3, MinIO, Hetzner) and restore, and deployment after every push (GitHub, GitLab, Gitea, Forgejo).
- Everything runs in rootless Podman under a separate user without sudo.

Not there yet: one app on several servers.

## Obuntu computers

- **Joining with a one-time code**, a key per computer (Ed25519 or in the TPM 2.0 chip), and no personal data in reports.
- **Signed rules** for screen lock, USB, firewall, software, browser, Wi-Fi and permissions, given out in waves with a safety check. Bring your own signing key if you like.
- **A security report** on the five Cyber Essentials controls, with signed proof you can save for an assessor.
- **Lock or wipe** a lost computer; a wipe always needs a yes at the computer.
- **Roles, sign-in and separation**: passwords, OIDC, Cloudflare Access or your directory, SCIM 2.0, an activity log, signed webhooks, and strict separation between organisations.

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
