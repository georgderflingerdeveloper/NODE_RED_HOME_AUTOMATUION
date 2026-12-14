#!/usr/bin/env bash
# Local CPU inference for the Reolink node. Model and runtime live outside the flow repository.
set -euo pipefail
if ! tesseract --list-langs 2>/dev/null | grep -qx eng; then
    sudo apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng
fi
runtime="$HOME/.local/share/georg-stallkamera"
mkdir -p "$runtime"
if ! "$runtime/venv/bin/python" -m pip --version >/dev/null 2>&1; then
    python3 -m venv "$runtime/venv"
fi
"$runtime/venv/bin/python" -m pip install 'opencv-python-headless==4.11.0.86' 'numpy<2.3' requests Pillow 'av>=14,<18' 'pyneolink==0.6.1'
upstream=https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/object_detection_yolox
work=$(mktemp -d "$runtime/.install.XXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
curl -fsSL --retry 2 "$upstream/object_detection_yolox_2022nov.onnx" -o yolox-s.onnx
echo 'c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063  yolox-s.onnx' | sha256sum --check
mv yolox-s.onnx "$runtime/"
