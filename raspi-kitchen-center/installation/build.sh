#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
cargo pi
cargo build --locked --release --target aarch64-unknown-linux-musl
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
name=Kuechenlicht-Installer.run
cp target/arm-unknown-linux-musleabihf/release/raspi-kitchen-center "$dir/arm32"
cp target/aarch64-unknown-linux-musl/release/raspi-kitchen-center "$dir/arm64"
cp ../package.json installation/{install.sh,kitchen-button.service,raspi-kitchen-center.service} "$dir/"
tar --sort=name --owner=0 --group=0 --mtime=@0 --mode=0644 -C "$dir" -czf "$dir/paket.tgz" arm32 arm64 package.json install.sh kitchen-button.service raspi-kitchen-center.service
sum=$(sha256sum "$dir/paket.tgz")
sed "s/@SUMME@/${sum%% *}/" installation/start.sh >"$name.part"
cat "$dir/paket.tgz" >>"$name.part"
chmod 755 "$name.part"
mv "$name.part" "$name"
./"$name" --paket-pruefen
