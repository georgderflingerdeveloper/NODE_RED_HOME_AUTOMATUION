#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
cargo fmt --check
cargo test --locked --workspace
cargo clippy --locked --all-targets -- -D warnings
cargo build --locked --release
cargo pi
cargo build --locked --release --target aarch64-unknown-linux-musl
arm=target/arm-unknown-linux-musleabihf/release/raspi-kitchen-center
emu="$PWD/.build/usr/bin/qemu-arm"
if ! test -x "$emu"; then emu="$(command -v qemu-arm)"; fi
dir="$(mktemp -d)"
trap 'if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi; rm -rf -- "$dir"' EXIT
target/release/raspi-kitchen-center --simulation <testfall.txt >"$dir/pc"
"$emu" -cpu arm1176 "$arm" --simulation <testfall.txt >"$dir/pi"
cmp "$dir/pc" "$dir/pi"
emu64="$PWD/.build/usr/bin/qemu-aarch64"
if ! test -x "$emu64"; then emu64="$(command -v qemu-aarch64)"; fi
"$emu64" target/aarch64-unknown-linux-musl/release/raspi-kitchen-center --simulation <testfall.txt >"$dir/pi64"
cmp "$dir/pc" "$dir/pi64"
RUNTIME_DIRECTORY="$dir" "$emu" -cpu arm1176 "$arm" --virtuell &
pid=$!
python3 - "$dir" <<'PY'
import json,socket,sys,time,pathlib
d=pathlib.Path(sys.argv[1])
rows=[json.loads(line) for line in (d/'pc').read_text().splitlines()]
assert rows[2]['di2'] and rows[2]['bewegungen']==1 and not any(rows[2]['soll'])
assert rows[4]['druecke']==1 and all(rows[4]['soll'])
assert rows[8]['rest_ms']==120000 and not any(rows[9]['soll'])
assert rows[10]['soll']==[True,True,True,False,False,False,False]
assert rows[11]['soll']==rows[10]['soll'] and not rows[11]['ok']
assert not any(rows[-1]['soll'])
for retry in range(100):
    if (d/'status').exists(): break
    time.sleep(0.05)
def command(text):
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(3)
        s.connect(str(d/'licht.sock'))
        s.sendall((text+'\n').encode())
        return json.load(s.makefile())
assert command("Rackstatus")["zustand"] != "ONLINE"
assert all(command('Küche ein')['soll'])
assert not command('50%')['ok']
assert all(command('STATUS')['soll'])
assert not any(command('Alles aus')['soll'])
time.sleep(1.2)
assert json.loads((d/'status').read_text())['laufzeit_ms']>=1000
print("PC, ARM1176, Taster, Melder und lokale Schnittstelle geprüft")
PY
