#!/usr/bin/env bash
set -euo pipefail
fehler() { echo "$*" >&2; exit 1; }
case ${1:-} in
    --hilfe|-h|--help)
        cat <<'HILFE'
Raspberry Pi OS mit systemd, ein USB-Gateway pro Pi
  sudo ./Kuechenlicht-Installer.run --zentral
  sudo ./Kuechenlicht-Installer.run --power
  sudo ./Kuechenlicht-Installer.run --lesen
  sudo ./Kuechenlicht-Installer.run --handbetrieb 05348586
  ./Kuechenlicht-Installer.run --pruefen
Bestehende Einstellungen bleiben ohne Optionen erhalten.
Für einen neuen Pi ist nur Lesen voreingestellt.
Handbetrieb nur am beaufsichtigten, lastfreien und CAN-getrennten Prüfstand.
Linux mit Node-RED und vorhandener SSH-Anmeldung per Schlüssel
  ./Kuechenlicht-Installer.run --verbinden benutzer@pi-zentral
  ./Kuechenlicht-Installer.run --verbinden-power benutzer@pi-power
HILFE
        exit 0 ;;
    --paket-pruefen)
        for file in arm32 arm64 package.json *.service; do test -s "$file"; done
        echo "Installationspaket vollständig und Prüfsumme korrekt"
        exit 0 ;;
    --verbinden|--verbinden-power)
        ((EUID!=0)) || fehler "Als Node-RED-Benutzer ohne sudo starten"
        [[ $# == 2 && $2 =~ ^[a-z_][a-z0-9_-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || fehler "SSH-Ziel fehlt oder ungültig"
        name=kitchen-button; conf=client; rolle=ZENTRAL
        if [[ $1 == --verbinden-power ]]; then name=kitchen-power; conf=power; rolle=POWER; fi
        antwort=$(echo Rackstatus | ssh -T -oBatchMode=yes -oStrictHostKeyChecking=yes -oConnectTimeout=5 "$2" /usr/local/bin/raspi-kitchen-center --bruecke)
        [[ $antwort == *"\"rack\":\"$rolle\""* ]] || fehler "Falscher Rackdienst"
        dir="$HOME/.config/raspi-kitchen-center"
        units="$HOME/.config/systemd/user"
        mkdir -p "$dir" "$units"
        if [[ -f "$units/$name.service" ]]; then cp -p "$units/$name.service" "$units/$name.service.bak"; fi
        echo "KITCHEN_PI_TARGET=$2" >"$dir/$conf.conf"
        sed -e "s/kitchen-button.sock/$name.sock/" -e "s/client.conf/$conf.conf/" -e "s/Küchentaster Laptop/$rolle/" kitchen-button.service >"$units/$name.service"
        install -m600 package.json "$dir/package.json"
        systemctl --user daemon-reload
        systemctl --user enable "$name.service"
        systemctl --user restart "$name.service"
        for i in {1..20}; do
            if python3 - "$XDG_RUNTIME_DIR/$name.sock" "$rolle" 2>/dev/null <<'PY'
import json,socket,sys
with socket.socket(socket.AF_UNIX) as s:
    s.settimeout(3)
    s.connect(sys.argv[1])
    s.sendall(b"Rackstatus\n")
    sys.exit(json.load(s.makefile()).get("rack")!=sys.argv[2])
PY
            then echo "$rolle verbunden"; exit 0; fi
            sleep 0.3
        done
        fehler "SSH-Socket nicht erreichbar" ;;
esac

case "$(uname -m):$(getconf LONG_BIT)" in
    aarch64:64|arm64:64) bin=arm64 ;;
    armv6l:32|armv7l:32|armv8l:32|aarch64:32) bin=arm32 ;;
    *) fehler "Raspberry Pi OS mit ARM 32 oder 64 Bit erforderlich" ;;
esac
chmod 700 "$bin"
"./$bin" --simulation <<<"STATUS" | grep -q '"ok":true' || fehler "Selbsttest fehlgeschlagen"
if [[ ${1:-} == --pruefen ]]; then echo "$bin lauffähig"; exit 0; fi
(( EUID==0 )) || fehler "Auf dem Pi mit sudo starten"
test -d /run/systemd/system || fehler "systemd erforderlich"
name=raspi-kitchen-center
unit=/etc/systemd/system/$name.service
exe=/usr/local/bin/$name
config=/etc/$name/rack.conf
version=/usr/local/share/$name/package.json
konto=${SUDO_USER:-}
nr=05348586
frei=
if [[ -f "$config" ]]; then
    nr=$(sed -n 's/^KITCHEN_RACK=//p' "$config")
    frei=$(sed -n 's/^KITCHEN_RELAY_RACK=//p' "$config")
elif [[ -f "$unit" ]] && grep -qx 'Environment=KITCHEN_RELAY_RACK=05348586' "$unit"; then
    frei=05348586
fi
while (($#)); do
    case "$1" in
        --benutzer) konto=${2:?Benutzer fehlt}; shift ;;
        --zentral) nr=05348586 ;;
        --power) nr=05317113; frei= ;;
        --lesen) frei= ;;
        --handbetrieb) frei=${2:?Gatewaynummer fehlt}; shift ;;
        *) fehler "Unbekannte Option $1" ;;
    esac
    shift
done
[[ "$nr" == 05348586 || "$nr" == 05317113 ]] || fehler "Unbekanntes Rack"
[[ -z "$frei" || ( "$nr" == 05348586 && "$frei" == "$nr" ) ]] || fehler "Freigabe passt nicht zu ZENTRAL"
[[ "$konto" =~ ^[a-z_][a-z0-9_-]*$ && "$konto" != root ]] && id "$konto" >/dev/null || fehler "SSH-Konto mit --benutzer angeben"
getent group kitchen-bridge >/dev/null || groupadd --system kitchen-bridge
usermod -aG kitchen-bridge "$konto"
if command -v modprobe >/dev/null; then modprobe cdc_acm || true; fi
usb=/etc/modules-load.d/kitchen-usb.conf
backup=$(mktemp -d /var/backups/kitchen.XXXXXXXX)
files=("$unit" "$exe" "$config" "$version" "$usb")
for f in "${files[@]}"; do
    if [[ -e "$f" ]]; then cp -a --parents "$f" "$backup"; fi
done
aktiv=0; auto=0
systemctl is-active --quiet "$name" && aktiv=1
systemctl is-enabled --quiet "$name" 2>/dev/null && auto=1
rollback() {
    trap - EXIT
    set +e
    systemctl stop "$name"
    if (( !auto )); then systemctl disable "$name"; fi
    for f in "${files[@]}"; do
        if [[ -e "$backup$f" ]]; then cp -a "$backup$f" "$f"; else rm -f "$f"; fi
    done
    systemctl daemon-reload
    if ((aktiv)); then systemctl start "$name"; fi
    echo "Installation fehlgeschlagen. Sicherung in $backup" >&2
    exit 1
}
if ((aktiv)); then systemctl stop "$name"; fi
trap rollback EXIT
install -d -m755 /usr/local/bin "/usr/local/share/$name" "/etc/$name"
printf 'KITCHEN_RACK=%s\nKITCHEN_RELAY_RACK=%s\n' "$nr" "$frei" >rack.conf
install -m600 rack.conf "$config"
echo cdc_acm >kitchen-usb.conf
install -D -m644 kitchen-usb.conf "$usb"
install -m755 "$bin" "$exe"
install -m644 package.json "$version"
install -m644 "$name.service" "$unit"
systemctl daemon-reload
if (( !auto )); then systemctl enable --no-reload "$name"; fi
systemctl start "$name"
systemctl is-active --quiet "$name"
rolle=ZENTRAL
if [[ "$nr" == 05317113 ]]; then rolle=POWER; fi
antwort=$(echo Rackstatus | "$exe" --bruecke)
[[ $antwort == *"\"rack\":\"$rolle\""* ]]
trap - EXIT
echo "$antwort"
echo "Dienst installiert. Sicherung in $backup"
