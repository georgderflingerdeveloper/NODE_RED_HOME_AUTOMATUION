#!/usr/bin/env bash
set -euo pipefail
umask 077
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
offset=$(awk '/^__ARCHIV__$/ {print NR+1; exit}' "$0")
tail -n +"$offset" "$0" >"$dir/paket.tgz"
cd "$dir"
echo "@SUMME@  paket.tgz" | sha256sum --check --status || { echo "Installationspaket beschädigt" >&2; exit 1; }
tar -xzf paket.tgz
bash ./install.sh "$@"
exit 0
__ARCHIV__
