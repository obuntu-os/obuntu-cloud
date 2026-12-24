# Obuntu Cloud and self-hosted directories

An organisation can manage its Obuntu computers in one of **two ways**. Pick per organisation; the PCs
enforce the same signed policy either way.

| | **Self-hosted Obuntu Directory** | **Obuntu Cloud** (on Cloudflare) |
|---|---|---|
| What it is | A Samba AD server you run (users, groups, Kerberos, file shares, Group Policy) | A device-management and policy service, run as Cloudflare Workers + D1 |
| Sign-in on the PC | Directory users (Kerberos/LDAP through SSSD), same account everywhere | Local accounts on each PC (a directory is *not* part of Cloud) |
| Admin sign-in | Directory admins | Your identity provider through OIDC: Cloudflare Access, Microsoft Entra, Google Workspace, Okta... |
| Identity (users, groups) | Yes: it **is** the identity system | No. Cloud manages *computers*, not people. Use it with local accounts, or with SSO on the web apps your people use |
| Policy | Signed policy from SYSVOL / a policy URL (`ENTERPRISE.md`) | Signed policy published through the API, fetched hourly (same format, same key check) |
| Inventory | Join state + `obuntu-diag` locally | Hourly check-in: OS version, pending updates, disk encryption, Secure Boot, firewall, pass/fail security checks |
| Compliance evidence (Cyber Essentials Plus) | Local report per PC | Per-device and whole-organisation export (JSON/CSV) grouped by the five CE control themes |
| Remote lock / wipe request | No | Yes: lock (screen), wipe *request* (recorded on the PC; never erases anything by itself) |
| App allow-lists | Through the signed policy (`apt`, browser extension allow-lists) | Same signed-policy sections, per update ring or group |
| Update rings | Publish different bundles to host groups | Rings with a delay (early gets it now, standard 24 h later...) |
| Who runs the server | You: a machine, backups, patches, DC replication | Cloudflare runs the platform; the *operator* runs the Worker (you, or Obuntu as a service) |
| Works off the office network | Only through a tunnel / VPN (below) | Yes, by design: the PC makes an outbound HTTPS request |
| Needs a Cloudflare account | Only if you choose the Tunnel option | Yes (the operator's) |
| Good for | Offices that want logins, file shares, one account across PCs | Fleets of laptops with local accounts, small organisations with no IT room, evidence for an assessor |
| Cost | Your hardware/VM | Cloudflare usage (below), usually a few dollars a month for a small fleet |

A computer can join a self-hosted Obuntu Directory, Obuntu Cloud, or **both together** (`identity_mode = "directory"` with
`directory_realm`, where the directory handles user Kerberos/LDAP sign-ins while Cloud provides off-network inventory,
compliance evidence, and remote support).

## Apps on your own servers (Deploy)

```
 browser ──HTTPS──▶ Obuntu Cloud ◀──HTTPS, outwards only── obuntu-deployd on your server ──▶ rootless Podman
 GitHub push ─────▶ (signed)                                                      └─▶ Caddy: ports 80 and 443
```

1. **Servers › Connect a server** gives one command. It installs Podman, git, `aardvark-dns` and `nftables` from Ubuntu, makes the user `obuntu-deploy`
   (no password, no sudo), lets it use ports 80 and up (`net.ipv4.ip_unprivileged_port_start`), and starts `obuntu-deployd.service`.
   The code in the command works once, for an hour, and is swapped for the server's own token. Cloud stores only hashes of both.
2. The server asks for work every 6 seconds, or every 1.5 seconds while somebody is looking. A job is a structured description, never a
   shell command. The only commands that come from you (build and start) run inside the app's own container.
3. **A deployment** gets the code or image, builds, starts the new version next to the old one, waits until it answers on its port (or on the
   health check page), moves the web address over, and then removes the old version. An app with its own storage, a database, or a
   service of several parts is stopped first, because two copies must not write to the same files; if the new one fails, the old one is started again.
4. **Networks:** each environment has its own Podman network. Only the web proxy is reachable from outside. Databases are never published.
5. **Secrets:** variables, access tokens and job descriptions are encrypted with `MASTER_KEY`. Values marked secret are not sent to the browser
   unless an owner or administrator asks to see them, which is recorded, and they are blanked out in logs.
6. **Backups** stay on the server (`/var/lib/obuntu-deployd/backups`), and can also be copied automatically to S3-compatible off-site storage
   (Cloudflare R2, Backblaze B2, AWS S3, MinIO or Hetzner) signed with AWS Signature Version 4. PostgreSQL, MariaDB and MongoDB are backed up while
   running; storage folders and Valkey pause for a moment. Before a restore, a copy of the current data is made; if a backup is no longer on the
   server, restore downloads it from off-site storage.
7. **Web addresses:** a new server gets `NAME.<its-ip>.sslip.io` over plain HTTP, so an app works at once. Set your own domain on the server page
   for HTTPS (Let's Encrypt through Caddy).

8. **Compose files** are read on the server, the way Compose reads them. Used: `image`, `environment`, `command`, `entrypoint`, `volumes` (named),
   `ports` and `expose` (only to find the website; nothing is published), `depends_on` (the order), `mem_limit`. The parts reach each other by the names in the
   file. Refused: `build`, `privileged`, `network_mode`, `cap_add`, `devices`, folders of the server itself and everything else that reaches outside.
   Not used, without a refusal: `healthcheck`, `restart` (always on), `deploy`, `networks`, `env_file` (put those values under Variables).
9. **Messages** (Activity › Messages): paste a webhook address of Discord, Slack or ntfy. That address is a secret, so it is not shown again.
10. **Terminal in the browser** (App › Terminal): owners and administrators can run commands inside any running container (`podman exec`, never on
    the host) with working directory tracking, container selection for Compose apps, secret masking, a 60-second limit and full audit logging.
11. **One app on several servers** (App › Settings): stateless apps (without local storage folders) can run on extra servers in the same
    organisation. Deploy, restart, start, stop, rollback and remove fan out to every assigned server, and each server reports its own live state
    and usage independently.

Who can do what: everyone sees apps and servers; help desk deploys, restarts and reads logs; owners and administrators do the rest.
Whoever can deploy an app can run any program on that server as the user `obuntu-deploy`, so give that role with care and don't put
two organisations that don't trust each other on one server.

Remove it from a server: `sudo sh /usr/local/lib/obuntu-deployd/install.sh --remove` (add `--delete-data` to delete the apps' data too).

## What cannot run on Cloudflare

A Samba AD domain controller (LDAP, Kerberos, SMB, DNS, replication) needs long-lived TCP/UDP servers and a
writable filesystem. **Cloudflare Workers cannot host that.** So Obuntu Cloud is deliberately *not* an AD
clone: it signs people in with OIDC and manages devices. If you need Kerberos and Group Policy, run the
self-hosted directory and, if its users are off-site, reach it through a tunnel (see the last section).

## How Obuntu Cloud works

```
 admin (browser/CLI)                                     PC (obuntu-enterprise)
   │  OIDC token (Access / Entra / Google)                 │  device key (Ed25519, root-only file)
   ▼                                                       ▼
 ┌────────────────── Cloudflare Worker  (src/) ───────────────────┐
 │ /v1/tenants /v1/join-codes /v1/policy /v1/devices /v1/compliance │  admin API, one tenant per request
 │ /v1/enrol  /v1/device/policy  /v1/device/checkin  /v1/device/leave │ device API, every call signed
 └───────────────────────────── D1 (SQLite) ───────────────────────┘
```

1. **Tenant.** An organisation is a tenant with its own *policy-signing key*. Two modes:
   * **service-signed** (default): the Worker generates the key, keeps the private half encrypted with a
     secret only the Worker has (`MASTER_KEY`), and signs bundles you publish through the API.
   * **bring-your-own-key**: you keep the private key (`minisign -G`; `minisign -S -l` to sign) and upload
     *already signed* bundles. The service stores only the public key and can **never** make a device accept
     a policy you did not sign. Choose this when the organisation does not want to trust the service with policy.
2. **Join code.** An admin creates a one-time code (`XXXX-XXXX-XXXX-XXXX`, 80 bits, valid up to 24 h, stored only as a
   hash, spent atomically by the first device that proves it holds a new key).
3. **Enrolment.** `obuntu-enterprise join --cloud https://cloud.example.com --code ...` (or *Join Obuntu Cloud* in the
   wizard) generates a device key on the PC, sends the code, the host name and the **public** key, and receives the
   organisation's policy-signing public key. The key's fingerprint is shown; pass `--fingerprint` to have it checked against
   the one your administrator gave you out-of-band, so even a mistaken service address cannot make a PC trust the wrong organisation.
4. **Policy.** The PC asks for any bundle newer than its serial. The service picks the newest that is unexpired, has reached
   the PC's ring and targets it (`host:`/`group:`). The PC verifies the bundle with the **same code as a self-hosted
   policy** (`enterprise/policy.py`: minisign signature, pinned key, org name, serial rollback refusal, expiry,
   targets) and applies it with `obuntu-policy` through the existing enforcers (screen lock, USB, firewall, apt
   sources, AI limits, browser policies, 802.1X Wi-Fi). A bundle that fails any check is dropped and the last good
   policy keeps being enforced. A service-signed tenant is re-signed by a cron trigger before expiry.
5. **Check-in.** Every hour (systemd timer `obuntu-cloud.timer`, 10 minutes of random jitter) the PC sends:
   `os_version, kernel, arch, client_version, updates_pending, security_updates_pending, reboot_required,
   disk_encrypted, secure_boot, firewall_enabled, policy_serial, policy_stale, ce_status` and a list of
   `{check id, pass}` from `obuntu-diag`, plus the host name (so an admin knows which computer it is).
   The client builds this from an allow-list and the service **drops everything else**, so a bug or a modified
   client cannot upload free text, user names, file names, IP or MAC addresses.
6. **Leave.** `obuntu-enterprise leave` tells the service (best effort), removes the managed policy, disables the timer and
   deletes the device key. An administrator can also remove a device from the console: its next request is refused and the PC shows
   "removed by an administrator" (policy already applied stays until it leaves).

### Update rings and health-gated automatic promotion

`PUT /v1/tenant/rings {"rings": {"early": 0, "standard": 24, "late": 72}, "gate": {"enabled": true, "min_pass_ratio": 0.9, "min_soaked": 1}}`,
then join codes carry a ring (`{"ring": "early"}`) and a device can be moved (`PATCH /v1/devices/<id> {"ring": "late"}`).
A new policy serial reaches each ring after its delay and — when the canary health gate is enabled — only once earlier
canary rings have applied that serial and met the minimum security-check pass ratio (`GET /v1/policy/<serial>/rollout`).
Operators can also pause, resume, or immediately promote any serial (`POST /v1/policy/<serial>/rollout`). Because bundles can
also be `targets = ["group:finance"]`, a ring and a group can be combined.

### Remote lock and confirmed wipe lifecycle

`POST /v1/devices/<id>/actions {"kind": "lock"}` locks the screen at the PC's next check-in (within the hour).
`{"kind": "wipe_request"}` delivers a wipe prompt to the PC (`queued` → `delivered`), which requires physical local
confirmation on the computer (`approved_locally` → `completed`, or `declined_locally`): Obuntu never erases a disk
without local approval. Administrators can inspect live action status (`GET /v1/actions`) or cancel any pending request
(`DELETE /v1/devices/<id>/actions/<action_id>`), which sends `cancel_actions` on the PC's next check-in. Completing a
wipe automatically revokes the device's Cloud credential.

### Compliance export (Cyber Essentials Plus)

`GET /v1/compliance?format=json|csv` returns, per device, the last check-in grouped by the five Cyber Essentials
control themes, and an organisation summary:

| Theme | Obuntu checks |
|---|---|
| Firewalls | CE-04 UFW default-deny |
| Secure configuration | CE-05 AppArmor, CE-06 Secure Boot, CE-07 LUKS, OS-01 genuine Ubuntu, SY-01 no failed services |
| User access control | CE-08 passwordless sudo off |
| Malware protection | AV-01 anti-malware active |
| Security update management | CE-01 direct security repos, CE-02 unattended upgrades, CE-03 no pending security patches, QL-01 vulnerability agent |

A device counts as *compliant* only if it is enrolled, reported within the stale window (default 48 h), every theme
passes, no security updates are pending and its policy is not stale. **This is evidence input for an assessor, not a
certificate**: the CE+ assessor still tests a sample of devices themselves.

## Security model

* **Device keys and TPM 2.0 attestation.** Each PC has its own Ed25519 key in `/etc/obuntu/enterprise/cloud-device.key`
  (or a **TPM 2.0 hardware-backed key** attested at enrolment with a NIST P-256 ECDSA / Ed25519 quote; join codes can require
  hardware keys via `require_tpm: true`, and `POST /v1/device/rotate-key` rotates keys while refusing TPM-to-software downgrades).
  Every request is signed over the method, path + query, a millisecond timestamp, a nonce, the body hash and the device id.
  The service refuses a bad signature, a clock more than 5 minutes off, a replayed nonce and a revoked device.
* **Signed policy.** The same minisign/Ed25519 bundles as self-hosted policy (`lock`, `screen`, `usb`, `firewall`, `apt`,
  `flatpak`, `snap`, `ai`, `voice`, `browser`, `wifi_8021x`, and `permissions`). The service stores the exact signed bytes and
  never re-serialises them. Devices pin the tenant key at enrolment and refuse bundles signed by anything else. With
  bring-your-own-key a compromised service can *withhold* policy but cannot forge it.
* **What a policy can do.** Only the sections the enforcers understand; it cannot run commands. It *can* add apt/Flatpak/Snap
  rules and firewall rules, so treat policy-signing access as administrator access (use bring-your-own-key and a hardware token for it).
* **Tenant isolation and data residency.** Shared tenants live in one D1 database where every table carries `tenant_id` and every
  query filters on it. For hard isolation, a tenant can bind its own **dedicated D1 / SQLite database** (`db_binding: "DB_..."`,
  keeping devices, policies, actions, nonces, archives, webhooks and audit rows completely out of the shared database) and set a
  **jurisdiction** (`global`, `eu`, `uk`, `us`, `fedramp`) forwarded as Durable Object jurisdiction boundaries and location hints.
* **Admin sign-in.** The Worker accepts an OIDC token (RS256/ES256) from an issuer you list, checks signature against the
  issuer's JWKS, `iss`, `aud` and expiry, and maps `(issuer, sub)` to an admin with a role (`owner`, `admin`, `helpdesk`, `auditor`; the earlier read-only `viewer` is now `auditor`).
  Behind Cloudflare Access the same check is applied to `Cf-Access-Jwt-Assertion`. E-mail invitations bind to the first
  sign-in only for issuers marked `trust_email`. The service never sees a password.
* **Administrator roles** (one table, `src/roles.ts`, checked before any handler runs):

  | | owner | admin | helpdesk | auditor |
  |---|---|---|---|---|
  | read devices, compliance, tenant | yes | yes | yes | yes |
  | read audit log, signed policies, administrators | yes | yes | no | yes |
  | create join codes, request a screen **lock** | yes | yes | yes | no |
  | publish policy (incl. `[permissions]`), rings, change a device's group or ring, revoke, wipe *request* | yes | yes | no | no |
  | add, change or remove administrators (`GET/POST /v1/admins`, `PATCH/DELETE /v1/admins/:id`) | yes | no | no | no |

  A change of role applies on the very next request; a tenant always keeps at least one owner. The *same* policy section
  that a self-hosted directory uses (`[permissions]`, see ENTERPRISE.md section 2b) is published through `POST /v1/policy`:
  `members` names local users per role, and `targets = ["group:finance"]` gives different people different roles on
  different groups of computers. Devices enforce it locally.
* **No admin can read user data**, because the service never receives any: the check-in has no files, browsing, keystrokes, screenshots,
  user names, locations or network addresses, and the API has no endpoint that reaches into a PC. Admin actions are written to an audit log.
* **Abuse.** Join-code guessing is 80 bits against a one-hour window, but put a Cloudflare rate-limiting rule on `/v1/enrol` anyway.

## Data residency and privacy

* What is stored: tenant name, admin e-mail addresses and roles, device host names, device public keys, the latest check-in
  per device, signed policies, an audit log. Nothing else.
* Workers run in Cloudflare's data centre nearest the caller. D1 can be created with a *location hint* (`--location weur`)
  but a hint is not a legal guarantee; if you need EU-only processing check Cloudflare's current Data Localization options
  (Regional Services, jurisdictions for R2/Durable Objects) before choosing this service.
* Obuntu Cloud is off unless an administrator hands a PC a join code. A PC that never joined contacts nothing.
* A managed PC never sends data to Obuntu the project: only to the service address its administrator gave it.

## Costs on Cloudflare

Cloudflare changes prices; the figures below are the structure and rough numbers at the time of writing, so check
<https://developers.cloudflare.com/workers/platform/pricing/> and the D1 page before relying on them.

| Piece | Used for | Free plan | Paid (Workers Paid, about $5/month) |
|---|---|---|---|
| **Workers** | API, web console & SCIM 2.0 | 100k requests/day | 10M requests/month included, then per million |
| **D1** | control plane & shared/dedicated tenant DBs | small daily row quotas | large included row reads/writes, 10 GB per database |
| **R2** (`EVIDENCE_BUCKET`) | immutable signed compliance evidence archives | 10 GB, no egress fees | per GB beyond |
| **Durable Objects** (`GUARD`) | `TenantGuard` per-tenant nonces & rate limits | limited free tier | usage-based |
| **Queues** (`EVENTS_QUEUE`) | async HMAC-signed SIEM webhooks & snapshots | none (falls back to direct delivery) | about 1M operations included |

Rule of thumb for this design: a PC makes **2 requests/hour** (about 1,500/month). Binding the `TenantGuard` Durable Object
(`GUARD`) moves device nonces and fixed-window rate limits off D1 into per-tenant Durable Object storage with alarm-driven
cleanup; when `GUARD`, `EVIDENCE_BUCKET`, or `EVENTS_QUEUE` are omitted (Workers Free or self-hosted SQLite), the service
transparently falls back to D1 / SQLite and direct delivery.

## Enterprise capabilities

* **Signed compliance evidence archives (`POST/GET/DELETE /v1/compliance/archives`):** stores point-in-time Cyber Essentials
  Plus JSON snapshots in R2 (`EVIDENCE_BUCKET`, or SQLite / `OBUNTU_CONSOLE_EVIDENCE_DIR` on self-hosted servers) with SHA-256
  verification on read, minisign signatures (`service` or detached `byo`), optional WORM retention locks (`locked: true`), and
  scheduled pruning once `retain_until` passes.
* **SIEM webhooks & Queues (`POST/GET/PATCH/DELETE /v1/webhooks`):** forwards structured audit and compliance events to HTTPS
  SIEM endpoints signed with `X-Obuntu-Signature-256: sha256=<hmac>` (secrets AES-GCM wrapped at rest, private/loopback/metadata
  SSRF targets blocked), fanning out through Cloudflare Queues (`EVENTS_QUEUE`) with automatic retry on 429/5xx.
* **SCIM 2.0 provisioning (`/scim/v2/Users`, `/scim/v2/Groups`, `POST /v1/scim/tokens`):** authenticates identity-provider
  connectors with per-tenant SHA-256 hashed bearer tokens (`scim_...`), synchronises computer/policy target groups (`GET /v1/groups`),
  provisions console administrators from role-mapped groups (`Domain Admins` / `Obuntu Console Owners`, `Obuntu Console Admins`,
  `Obuntu Console Helpdesk`, `Obuntu Console Auditors`), and immediately revokes both the `admins` seat and any live browser
  sessions when a user is deprovisioned.
* **Deploy status:** no Cloudflare account was used to build or test this repository; tests run locally against in-memory SQLite
  and structural R2 / Durable Object / Queue adapters (`npm test` and `npm run typecheck`), and nothing is deployed unless an
  operator chooses to deploy to their own account.

## Using it

Admin API (all JSON; `Authorization: Bearer <OIDC token>`):

```
POST /v1/tenants {"name": "Example Ltd", "signing_mode": "service"|"byo", "signing_pubkey": "RW..."}   (when ALLOW_SIGNUP=1)
POST /v1/join-codes {"ttl_minutes": 60, "ring": "standard", "groups": ["finance"]}      -> {"code": "ABCD-..."} (shown once)
POST /v1/policy {"settings": {"screen": {"lock_after_seconds": 300}, "usb": {"storage": "block"}}, "targets": [], "ttl_days": 30}
POST /v1/policy {"bundle": "<signed JSON text>", "signature": "<.minisig text>"}         (bring-your-own-key)
GET  /v1/devices   /v1/devices/<id>   DELETE /v1/devices/<id>   POST /v1/devices/<id>/actions
GET  /v1/compliance?format=csv        GET /v1/audit
```

On a PC: `obuntu-enterprise join --cloud https://cloud.example.com --code ABCD-EFGH-JKLM-NPQR [--fingerprint ...]`,
`obuntu-enterprise cloud status|sync`, `obuntu-enterprise leave`; or *Setup → Security → Organisation → Join Obuntu Cloud*.

### Deploying (the owner's decision: nothing is deployed from this repository)

You need: a Cloudflare account (the Free plan is enough to try; Workers Paid for a real fleet), Node 22+ and
`wrangler`, an OIDC identity provider (or a Cloudflare Access application: its AUD tag is the `audience`), and optionally a domain.

```
npm install
npx wrangler d1 create obuntu-cloud           # paste the database_id into wrangler.toml
npx wrangler d1 migrations apply obuntu-cloud --remote
openssl rand -base64 32 | npx wrangler secret put MASTER_KEY
# edit wrangler.toml: OIDC_ISSUERS, PUBLIC_URL, route; then deploy:
npx wrangler deploy
```

`wrangler.toml` in the repository holds placeholders only (`example.com`, an all-zero database id). Back up the D1 database
(`wrangler d1 export`) and keep `MASTER_KEY` somewhere safe: without it service-signed tenant keys cannot be unwrapped.
Local testing needs no account: `npm test` (Node 22+), or `npm run dev` after `npm install`.

## Web console

The console is a web page, so an administrator can manage the fleet from any browser. It has the same
eleven sections as the desktop app (Overview, Devices & inventory, Users & groups, Join / Leave, Policy & permissions,
Network & access, Apps, Updates, Diagnostics, Compliance, Remote support), in Obuntu's look, light or dark, and works on a
phone. It is plain HTML, CSS and JavaScript served by the service itself: no framework, and no request to any other site
(fonts and icons included).

- **Sign-in:** OIDC (authorization code with PKCE) or, behind Cloudflare Access, its assertion; on a self-hosted server also
  a directory (Samba AD) user name and password. The browser only ever holds a random session cookie (`HttpOnly`,
  `SameSite=Strict`, `Secure` and `__Host-` on HTTPS); the server stores a hash of it. Sessions end after 12 hours, or 2 hours idle.
- **Roles:** every route checks the administrator's role on the server from the one table in `src/roles.ts`
  (owner, admin, helpdesk, auditor). The page hides what a role cannot do, but hiding is only a courtesy. Policy &
  permissions has a form for the `[permissions]` section (who is Administrator, Helpdesk or User, by domain group or named user,
  what each role may do) next to a **plan** step that validates, diffs against the current policy and shows which rings get it when.
- **Safety:** CSRF token plus same-origin checks on every change, strict CSP (`script-src 'self'; style-src 'self'`), no inline
  script or style, per-address and per-session rate limits, an audit entry for every sign-in and change, remote lock and wipe
  request only after typing the computer's name, nothing sensitive in `localStorage`.

**Cloudflare:** `wrangler.toml` serves `console/public` as Workers Static Assets next to the API (`main = "src/worker.ts"`).
Apply migration `0003_console.sql` with the others. Nothing is deployed from this repository.

**Self-hosted** (SQLite, no Cloudflare): the same code runs under Node 22.18+.

```
sudo ./selfhost/obuntu-console-setup --org "Example Ltd" --public-url https://console.example.com \
     --directory-realm CORP.EXAMPLE        # or: --oidc-issuer URL --oidc-client-id ID --owner-email you@example.com
```

It installs to `/opt/obuntu-console`, writes `/etc/obuntu-console/console.env`, creates the organisation and a private
master key, and enables `obuntu-console.service` (hardened, listens on 127.0.0.1:8787). Put HTTPS in front (a reverse proxy,
`TLS_CERT`/`TLS_KEY`, or a Cloudflare Tunnel). With a directory, groups decide the role: `Domain Admins` is owner,
`Obuntu Console Admins` admin, `Obuntu Console Helpdesk` helpdesk, `Obuntu Console Auditors` auditor (override with
`DIRECTORY_ROLES`); the role is refreshed at each sign-in. Tests: `npm test` covers roles, CSRF, tenant isolation,
the console's rendering with fixture data, and a loopback smoke test of the self-hosted server.

## Reaching a self-hosted directory from anywhere

A directory server should not open LDAP/Kerberos/SMB to the internet. Two ways to reach it from outside the office
with **no inbound port open**, and both are optional:

| | Cloudflare Tunnel (`cloudflared`) | Tailscale |
|---|---|---|
| Direction | server connects *out* to Cloudflare | server and PCs connect *out* to the tailnet |
| Raw LDAP/Kerberos/SMB, UDP included | Through private-network routing: clients need Cloudflare WARP (a "public hostname" tunnel is HTTP(S) only) | Yes, any TCP/UDP, subnet router for the DC |
| Access control | Cloudflare Zero Trust policies and device posture | Tailscale ACLs |
| Needs a Cloudflare account | Yes (Zero Trust, free tier for small teams) | A Tailscale account (or self-hosted Headscale) |
| Simplest for AD | No | Yes |

Whichever you choose, the PC needs the tunnel **up at boot** (before the login screen) so a directory user can sign in
off-site the first time; SSSD caches credentials afterwards. Kerberos and the domain's DNS names must also work through it
(a private DNS resolver for the domain, or Tailscale split DNS).

**Server-side helper (only runs if you choose it):**

```
obuntu-tunnel plan                      # shows exactly what would change; changes nothing
echo "<tunnel token>" | sudo obuntu-tunnel setup
obuntu-tunnel status | remove
```

`setup` stores the token in `/etc/obuntu/cloudflared/tunnel.env` (mode 600, never on a command line or in logs) and runs
`cloudflared tunnel run` as a sandboxed service (`obuntu-cloudflared.service`). It does not touch the firewall, does not
open any port, and does not install packages: install `cloudflared` from Cloudflare's own repository first
(<https://pkg.cloudflare.com/>), because Obuntu does not add third-party sources on its own. Create the tunnel and its
private-network routes in the Cloudflare Zero Trust dashboard; the tool only runs the connector. Nothing is configured on
client PCs by this helper: clients join the WARP or Tailscale network the way your administrator documents.
