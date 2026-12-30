#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
version=$(node -p "require('../package.json').version")
test "$(node -p "require('./package.json').version")" = "$version"
node --test tests/*.test.mjs
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
(cd eaton && cargo test --locked && cargo pi && cargo build --locked --release --target aarch64-unknown-linux-musl)
mkdir -p "$stage"/{project,arm32,arm64}
cp -a nodes flows.json settings.js kitchen.cjs rooms.cjs package*.json shared/{waveshare-relay,kitchen-backup}.cjs "$stage/project"
cp shared/kitchen-button.{js,html} "$stage/project/nodes/"
# Node.js und Node-RED stammen von PICENTER2. Nur die Dashboard-Abhängigkeiten mitnehmen.
npm ci --prefix "$stage/project" --omit=dev --ignore-scripts --no-audit --no-fund --prefer-offline
cp ../package.json install.sh picenter-node-red.service "$stage"
cp eaton/target/arm-unknown-linux-musleabihf/release/{picenter-eaton,bridge} "$stage/arm32/"
cp eaton/target/aarch64-unknown-linux-musl/release/{picenter-eaton,bridge} "$stage/arm64/"
(cd "$stage" && find . -type f -print0 | sort -z | xargs -0 sha256sum > ../"$(basename "$stage")".sums)
mv "$stage.sums" "$stage/SHA256SUMS"
mkdir -p dist
file="dist/PICENTER-$version.tar.gz"
tar --sort=name --owner=0 --group=0 -C "$stage" -cf - . | gzip -1 > "$file.part"
mv "$file.part" "$file"
sha256sum "$file"
