"""Virtuelle Gegenstelle für den echten JSON-Kanal des Node-RED-Handbetriebs."""
import json
from pathlib import Path
import sys
import xn300_usb
from xn300_manual import manual_session, report
from xn300_test_port import TestPort

settings = json.loads(sys.stdin.buffer.readline())
assert settings["identity"] == "1-3:7:/dev/ttyACM3"
port = TestPort(sys.argv[1])
port.blocks = json.loads(Path("test/fixtures/xn300.json").read_text())
if settings["project"] == settings["actual"]:
    port.blocks["project"] = port.blocks["actual"]
if port.fail == "occupied":
    port.active = True
if port.fail == "existing":
    port.value = 2
result = manual_session(xn300_usb, port, settings, port.blocks)
if result["state"] == "blocked":
    assert not port.commands
else:
    assert port.commands[-1] == "stop"
    assert port.active == (port.fail in ("stuck", "interrupted"))
    if port.fail in ("off", "interrupted"):
        assert port.value and result["state"] == "unknown"
    else:
        assert port.value == 0
    if port.fail in ("complete", "delayed"):
        assert port.commands == ["start", "on", "on", "on", "off", "stop"]
    if port.fail in ("timeout", "lost", "idle", "interrupted"):
        assert port.commands == ["start", "on", "off", "stop"]
    if port.fail == "idle":
        assert port.on_reads >= 12
        assert result["reason"] == "watchdog"
    if port.fail == "interrupted":
        assert result["reason"] == "io3" and result["stage"] == "stop"
report(result)
