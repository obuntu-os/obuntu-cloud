#!/bin/sh
# Connects this computer to Obuntu Cloud as a server for apps and databases.
#   curl -fsSL https://CLOUD/agent/install.sh | sudo sh -s -- --url https://CLOUD --code obj_...
#   sudo sh /usr/local/lib/obuntu-deployd/install.sh --remove [--delete-data]
# It installs Podman and git from Ubuntu, makes the user obuntu-deploy (no password, no sudo) that owns every
# container, lets that user use ports 80 and up, and starts the service obuntu-deployd, which only connects outwards.
set -eu
url="" code="" http=80 https=443 remove=0 data=0 extra=""
while [ $# -gt 0 ]; do case "$1" in
  --url) url="${2%/}"; shift 2 ;; --code) code="$2"; shift 2 ;; --http-port) http="$2"; shift 2 ;; --https-port) https="$2"; shift 2 ;;
  --allow-http) extra="--allow-http"; shift ;; --remove) remove=1; shift ;; --delete-data) data=1; shift ;; *) echo "Unknown option: $1" >&2; exit 2 ;;
esac; done
say() { printf '\n\033[1m%s\033[0m\n' "$1"; }
[ "$(id -u)" = 0 ] || { echo "Run this with sudo." >&2; exit 1; }
user=obuntu-deploy lib=/usr/local/lib/obuntu-deployd state=/var/lib/obuntu-deployd unit=/etc/systemd/system/obuntu-deployd.service

if [ "$remove" = 1 ]; then
  systemctl disable --now obuntu-deployd.service 2>/dev/null || true
  if id "$user" >/dev/null 2>&1; then
    uid=$(id -u "$user")                    # everything of this user ends with its session, containers included
    loginctl disable-linger "$user" 2>/dev/null || true
    systemctl stop "user@$uid.service" 2>/dev/null || true
    for sig in TERM KILL; do
      for p in $(ps -o pid= -u "$user" 2>/dev/null); do kill -s "$sig" "$p" 2>/dev/null || true; done
      sleep 2
    done
    if [ "$data" = 1 ]; then userdel "$user"; rm -rf /var/lib/obuntu-deployd; fi
  fi
  rm -f "$unit" /etc/sysctl.d/60-obuntu-deployd.conf; rm -rf /usr/local/lib/obuntu-deployd; systemctl daemon-reload
  [ "$data" = 1 ] && echo "Removed, with all apps and data." || echo "Removed. Data and backups are still in $state (delete them with --delete-data)."
  exit 0
fi

[ -n "$url" ] && [ -n "$code" ] || { echo "Copy the whole command from Cloud: --url and --code are needed." >&2; exit 2; }
command -v apt-get >/dev/null && command -v systemctl >/dev/null || { echo "This needs Ubuntu or Debian with systemd." >&2; exit 1; }
for p in "$http" "$https"; do
  if ss -Hltn "sport = :$p" 2>/dev/null | grep -q .; then echo "Port $p is already used by another program on this computer. Stop that web server first, or add --http-port and --https-port." >&2; exit 1; fi
done

say "Installing Podman and git"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
apt-get -qq update
apt-get -qq install -y --no-install-recommends podman git aardvark-dns netavark nftables passt uidmap slirp4netns curl ca-certificates python3 python3-yaml dbus-user-session >/dev/null

say "Making a separate user for your apps"
install -d -m 0755 "$lib"
if ! id "$user" >/dev/null 2>&1; then useradd --system --create-home --home-dir "$state/home" --shell /usr/sbin/nologin "$user"; fi
grep -q "^$user:" /etc/subuid || usermod --add-subuids 700000-765535 --add-subgids 700000-765535 "$user"
install -d -m 0711 -o "$user" -g "$user" "$state"
uid=$(id -u "$user")
low=$http; [ "$https" -lt "$low" ] && low=$https
if [ "$low" -lt 1024 ]; then echo "net.ipv4.ip_unprivileged_port_start=$low" > /etc/sysctl.d/60-obuntu-deployd.conf; sysctl -q -p /etc/sysctl.d/60-obuntu-deployd.conf; fi
loginctl enable-linger "$user"
systemctl start "user@$uid.service"

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
curl -fsSL "$url/agent/obuntu-deployd" -o "$tmp/obuntu-deployd"
curl -fsSL "$url/agent/install.sh" -o "$tmp/install.sh"
python3 -c 'import sys; compile(open(sys.argv[1]).read(), "obuntu-deployd", "exec")' "$tmp/obuntu-deployd"
install -m 0755 "$tmp/obuntu-deployd" "$tmp/install.sh" "$lib/"

cat > "$unit" <<UNIT
[Unit]
Description=Obuntu Cloud server program
After=network-online.target user@$uid.service
Wants=network-online.target user@$uid.service

[Service]
User=$user
Environment=HOME=$state/home XDG_RUNTIME_DIR=/run/user/$uid DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus OBUNTU_DEPLOYD_STATE=$state
WorkingDirectory=$state
ExecStart=/usr/bin/python3 $lib/obuntu-deployd run
Restart=always
RestartSec=5
# The apps live in the user's own session, so restarting this service leaves them running.
KillMode=process
UMask=0077

[Install]
WantedBy=multi-user.target
UNIT

say "Connecting to $url"
systemctl stop obuntu-deployd.service 2>/dev/null || true
again=""; [ -e "$state/config.json" ] && again="--again"
(cd "$state" && runuser -u "$user" -- env HOME="$state/home" XDG_RUNTIME_DIR="/run/user/$uid" OBUNTU_DEPLOYD_STATE="$state" python3 "$lib/obuntu-deployd" join --url "$url" --code "$code" --http-port "$http" --https-port "$https" $extra $again)
if command -v ufw >/dev/null && ufw status | grep -q "^Status: active"; then
  say "Opening ports $http and $https in the firewall, for your visitors"
  ufw allow "$http/tcp" >/dev/null; ufw allow "$https" >/dev/null
fi
systemctl daemon-reload
systemctl enable --now obuntu-deployd.service >/dev/null 2>&1
say "Done. Go back to Cloud: the server is there."
