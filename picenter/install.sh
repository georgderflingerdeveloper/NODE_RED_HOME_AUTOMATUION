#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
fail() { echo "$*" >&2; exit 1; }
sha256sum --quiet -c SHA256SUMS
case "$(uname -m):$(getconf LONG_BIT)" in
    armv6l:32|armv7l:32|armv8l:32|aarch64:32) arch=arm32 ;;
    aarch64:64|arm64:64) arch=arm64 ;;
    *) fail "Nur für Raspberry Pi OS mit ARM" ;;
esac
/usr/bin/node --check project/nodes/picenter.js
/usr/bin/node -e 'if (require("./project/package.json").version!==require("./package.json").version) process.exit(1)'
test -r /usr/lib/node_modules/node-red/red.js || fail "Node-RED fehlt."
/usr/bin/node -e 'if (Number(process.versions.node.split(".")[0])<18) process.exit(1)'
if [[ ${1:-} = --check ]]; then exit 0; fi
(( EUID==0 )) || fail "Installation mit sudo starten."
[[ ${1:-} = --picenter && $# == 2 ]] || fail "Auf PICENTER mit --picenter <SSH-Konto> starten."
[[ ${HOSTNAME,,} = picenter2 && $(cat /sys/class/net/eth0/address) = b8:27:eb:73:31:b5 ]] ||
    fail "Erwartet wird PICENTER2 mit dem bestätigten LAN-Adapter."
ip -4 -o addr show dev eth0 | grep -q ' 192\.168\.0\.150/' || fail "Adresse von PICENTER2 prüfen."
account=$2
[[ "$account" =~ ^[a-z_][a-z0-9_-]*$ && "$account" != root ]] && id "$account" >/dev/null || fail "SSH-Konto fehlt."
getent group kitchen-bridge >/dev/null || groupadd --system kitchen-bridge
id picenter >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /var/lib/picenter --gid kitchen-bridge --shell /usr/sbin/nologin picenter
usermod -aG kitchen-bridge "$account"
unit=picenter-node-red.service
app=/opt/picenter
data=/var/lib/picenter
bridge=/usr/local/bin/raspi-kitchen-center
backup=$(mktemp -d /var/backups/picenter.XXXXXXXX)
echo "Sicherung $backup"
paths=("$app" "$data" "/etc/systemd/system/$unit")
if [[ ! -e "$bridge" ]]; then paths+=("$bridge"); fi
for f in "${paths[@]}"; do
    if [[ -e "$f" ]]; then cp -a --parents "$f" "$backup"; fi
done
# GEORGSHOME2 auf 1880 versorgt weiterhin das Kinderzimmer.
services=("$unit" raspi-kitchen-center.service)
running=()
enabled=()
for service in "${services[@]}"; do
    if systemctl is-active --quiet "$service"; then running+=("$service"); fi
    if systemctl is-enabled --quiet "$service" 2>/dev/null; then enabled+=("$service"); fi
done
printf '%s\n' "${running[@]}" > "$backup/active"
printf '%s\n' "${enabled[@]}" > "$backup/enabled"
rollback() {
    trap - EXIT
    set +e
    systemctl disable --now "$unit"
    for f in "${paths[@]}"; do
        if [[ -e "$f" ]]; then mv "$f" "$backup/failed-$(basename "$f")"; fi
        if [[ -e "$backup$f" ]]; then cp -a "$backup$f" "$f"; fi
    done
    systemctl daemon-reload
    for service in "${enabled[@]}"; do systemctl enable "$service"; done
    for service in "${running[@]}"; do systemctl start "$service"; done
    fail "Installation abgebrochen, Rücksicherung aus $backup prüfen."
}
trap rollback EXIT
for service in "${running[@]}"; do systemctl stop "$service"; done
for service in "${enabled[@]}"; do systemctl disable "$service"; done
install -d -m755 "$app"
install -m644 package.json "$app/"
if [[ -d "$app/node-red" ]]; then mv "$app/node-red" "$backup/previous-node-red"; fi

chown -R root:root "$app"
install -d -m750 -o picenter -g kitchen-bridge "$data"
cp -r project/. "$data/"
install -m755 "$arch/picenter-eaton" "$data/picenter-eaton"
chown -R picenter:kitchen-bridge "$data"
if [[ ! -e "$bridge" ]]; then install -D -m755 "$arch/bridge" "$bridge"; fi
install -m644 "$unit" "/etc/systemd/system/$unit"
systemctl daemon-reload
systemctl enable "$unit"
systemctl restart "$unit"
for i in {1..120}; do
    if curl -sf --max-time 2 http://127.0.0.1:1881/editor/flows | grep -q '"center_rust"' &&
       echo Status | "$bridge" --bruecke | grep -q '"center":"PICENTER"'; then
        systemctl is-active --quiet "$unit"
        cmp package.json "$app/package.json"
        cmp project/package.json "$data/package.json"
        trap - EXIT
        echo Status | "$bridge" --bruecke | /usr/bin/node -e 'let s=JSON.parse(require("fs").readFileSync(0)); console.log(s.center,s.modus,s.fehler||"",s.ist)'
        exit 0
    fi
    sleep 1
done
fail "Projektstart oder lokale Brücke fehlt."
