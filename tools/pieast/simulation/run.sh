#!/usr/bin/env bash
# Run with the compiled PIEAST light.exe and its matching Phidget21.NET.dll.
set -euo pipefail
if (( $# < 2 || $# > 4 )); then
    echo "Usage: $0 light.exe Phidget21.NET.dll [seeds [parallel-rounds]]" >&2
    exit 2
fi
source_dir=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cp -- "$1" "$work/light.exe"
cp -- "$2" "$work/Phidget21.NET.dll"
cd "$work"
cc -std=c99 -pthread -O2 -shared -fPIC "$source_dir/phidget-simulation.c" -o libphidget21.so
mcs -r:Phidget21.NET.dll -out:GalleryVariations.exe "$source_dir/GalleryVariations.cs"
LD_LIBRARY_PATH="$work" mono GalleryVariations.exe "${3:-25000}" "${4:-2000}"
