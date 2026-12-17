#!/usr/bin/env bash
# Package the self-hosted Obuntu Enterprise Center (`obuntu-console`) into an Architecture: all
# .deb for the GPG-signed obuntu.dev APT repository (`sudo apt install obuntu-console`).
# Usage: scripts/build-console-deb.sh [version] [out-dir]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VER="${1:-$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).version)' "$ROOT/package.json")}"
OUT="${2:-$ROOT/build/debs}"

[[ "$VER" =~ ^[0-9][0-9A-Za-z.+~-]*$ ]] || { echo "Invalid Debian version: $VER" >&2; exit 2; }

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

APP="$STAGE/opt/obuntu-console"
mkdir -p \
  "$STAGE/DEBIAN" \
  "$APP/src" "$APP/selfhost" "$APP/migrations" "$APP/console" \
  "$STAGE/usr/sbin" \
  "$STAGE/lib/systemd/system" \
  "$STAGE/usr/share/doc/obuntu-console" \
  "$OUT"

for f in "$ROOT"/src/*.ts; do
  [[ "$f" == *.d.ts ]] && continue
  cp -f "$f" "$APP/src/"
done
cp -f "$ROOT"/selfhost/*.ts "$APP/selfhost/"
cp -f "$ROOT/selfhost/obuntu-console.service" "$APP/selfhost/obuntu-console.service"
cp -f "$ROOT/selfhost/obuntu-console-setup" "$APP/selfhost/obuntu-console-setup"
cp -f "$ROOT"/migrations/*.sql "$APP/migrations/"
cp -r "$ROOT/console/public" "$APP/console/public"
cp -f "$ROOT/package.json" "$APP/package.json"

install -m 0755 "$ROOT/selfhost/obuntu-console-setup" "$STAGE/usr/sbin/obuntu-console-setup"
install -m 0644 "$ROOT/selfhost/obuntu-console.service" "$STAGE/lib/systemd/system/obuntu-console.service"
install -m 0644 "$ROOT/docs/OBUNTU-CLOUD.md" "$STAGE/usr/share/doc/obuntu-console/OBUNTU-CLOUD.md"
install -m 0644 "$ROOT/LICENSE" "$STAGE/usr/share/doc/obuntu-console/copyright"

chmod -R a+rX,go-w "$STAGE/opt" "$STAGE/usr" "$STAGE/lib"
chmod 0755 "$APP/selfhost/obuntu-console-setup" "$STAGE/usr/sbin/obuntu-console-setup"

SIZE="$(du -sk "$STAGE/opt" "$STAGE/usr" "$STAGE/lib" | awk '{s+=$1} END {print s}')"

cat > "$STAGE/DEBIAN/control" <<CTRL
Package: obuntu-console
Version: ${VER}
Section: admin
Priority: optional
Architecture: all
Installed-Size: ${SIZE}
Maintainer: Obuntu <security@obuntu.local>
Depends: adduser
Recommends: nodejs (>= 22.18), ldap-utils
Homepage: https://github.com/obuntu-os/obuntu-cloud
Description: Self-hosted Obuntu Enterprise Center web console and device API
 Optional self-hosted fleet management, signed policy distribution, Cyber
 Essentials Plus compliance evidence archive, SIEM webhooks, and SCIM 2.0
 provisioning server for Obuntu PCs and Obuntu Directory (Samba AD) servers.
 .
 Installing this package does not enable or expose any network service until
 an administrator runs: sudo obuntu-console-setup --org ...
CTRL

cat > "$STAGE/DEBIAN/prerm" <<'PRERM'
#!/bin/sh
set -e
if [ "$1" = "remove" ] && command -v systemctl >/dev/null 2>&1; then
  systemctl disable --now obuntu-console.service >/dev/null 2>&1 || true
fi
exit 0
PRERM
chmod 0755 "$STAGE/DEBIAN/prerm"

DEB="$OUT/obuntu-console_${VER}_all.deb"
dpkg-deb -Zzstd -z1 --build --root-owner-group "$STAGE" "$DEB"
echo "Built $DEB"
