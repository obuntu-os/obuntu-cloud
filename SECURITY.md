# Security Policy

## Scope

This repository holds **Obuntu Cloud** and the **Enterprise Center** web console (both the Cloudflare Workers + D1 service and the self-hosted Node + SQLite `obuntu-console` package). Obuntu OS works 100% standalone without this service; no computer contacts Obuntu Cloud unless an administrator explicitly enrols it with a one-time join code.

## Security Guarantees

- **Zero personal data in telemetry:** device check-ins are strictly allow-listed (`src/device.ts`); user names, file paths, browsing data, clipboard contents, screenshots, IP addresses, MAC addresses, and hardware serial numbers are dropped at ingest.
- **Cryptographic policy & evidence verification:** policies and archived Cyber Essentials Plus evidence snapshots are signed with Ed25519 / minisign (`Ed`). Devices pin the organisation's public key at enrolment and verify exact signed bytes locally; bring-your-own-key (`byo`) tenants hold their own offline private key so even a compromised server cannot forge policy.
- **Per-device hardware & software keys:** every device authenticates each request (`OBUNTU1`) with its own Ed25519 key, 5-minute clock-skew bound, body SHA-256, and single-use nonce (`TenantGuard` Durable Object or D1/SQLite). Join codes can require **TPM 2.0** hardware attestation quotes (`require_tpm: true`), and key rotation refuses TPM-to-software downgrades.
- **Confirmed remote actions:** remote wipe requests (`wipe_request`) require typed hostname confirmation in the console and physical local approval on the target computer; Obuntu never erases a disk automatically on server instruction.
- **Hardened browser console:** `HttpOnly`, `SameSite=Strict`, `__Host-` session cookies (only SHA-256 hashes stored at rest), per-session CSRF tokens + `Origin` / `Sec-Fetch-Site` enforcement, strict Content Security Policy (`default-src 'none'; script-src 'self'; style-src 'self'`), zero external CDN requests, zero `innerHTML`, and nothing sensitive in `localStorage`.
- **Secrets & outbound safety:** tenant signing keys and SIEM webhook HMAC secrets are wrapped at rest with AES-256-GCM (`MASTER_KEY` + tenant/webhook AAD). Join codes, session IDs, and SCIM 2.0 bearer tokens are stored only as SHA-256 hashes. Outbound SIEM webhook URLs enforce HTTPS and block loopback, RFC1918, CGNAT, link-local, and cloud metadata SSRF targets.
- **Self-hosted systemd sandboxing:** `obuntu-console.service` runs as an unprivileged system user on `127.0.0.1:8787` with `ProtectSystem=strict`, `ProtectHome=yes`, `NoNewPrivileges=yes`, `PrivateTmp=yes`, `PrivateDevices=yes`, and empty `CapabilityBoundingSet`.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Report suspected vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/obuntu-os/obuntu-cloud/security/advisories/new) on `obuntu-os/obuntu-cloud` with reproduction steps and affected endpoints or components.
