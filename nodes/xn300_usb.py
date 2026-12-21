"""Eaton XN300 am Linux-USB-Bus, ohne Zugriff auf fremde serielle Geräte."""

import json
import os
from pathlib import Path
import re
import sys
import time

# XN300-Assist 2.20, XN300GW.inf. Die Kennung belegt nur die Gateway-Familie.
USB_ID = "188a:3100"
USB_ROOT = Path("/sys/bus/usb/devices")
TTY_NAME = re.compile(r"tty(?:ACM|USB)[0-9]+")
# Dreimal am virtuellen COM-Port von XN300-Assist 2.20 bei „Online“ beobachtet.
ONLINE_REQUEST = bytes.fromhex("45 07 00 00 80 00 00 00 5f")
MAX_REPLY = 4096


def usb_id(device):
    vendor = (device / "idVendor").read_text().strip()
    product = (device / "idProduct").read_text().strip()
    return f"{vendor}:{product}".lower()


def describe_gateway(device, dev_root):
    drivers = set()
    ports = []
    for interface in sorted(device.glob(device.name + ":*")):
        driver = interface / "driver"
        if driver.is_symlink():
            drivers.add(driver.readlink().name)
        # cdc_acm legt tty/ttyACMn an, USB-Serial ggf. ttyUSBn/tty/ttyUSBn.
        for folder in (interface / "tty", *interface.glob("ttyUSB*/tty")):
            for entry in folder.glob("tty*"):
                if not TTY_NAME.fullmatch(entry.name):
                    continue
                port = dev_root / entry.name
                ports.append({"path": str(port), "accessible": os.access(port, os.R_OK | os.W_OK)})
    return {"location": device.name, "number": (device / "devnum").read_text().strip(),
            "drivers": sorted(drivers), "ports": ports}


def discover(usb_root=USB_ROOT, dev_root=Path("/dev")):
    devices = []
    for device in sorted(usb_root.iterdir()):
        if not re.fullmatch(r"[0-9]+-[0-9.]+", device.name):
            continue
        try:
            if usb_id(device) == USB_ID:
                devices.append(describe_gateway(device, dev_root))
        except FileNotFoundError:
            # Abziehen während der Abfrage ist ein normaler Zustandswechsel.
            continue
    return {"usbId": USB_ID, "devices": devices, "ioConfirmed": False}


def single_port(report):
    if not report["devices"]:
        raise ValueError("Kein XN300 am USB erkannt.")
    if len(report["devices"]) != 1:
        raise ValueError("Zum Verbindungstest nur ein XN300 anschließen.")
    ports = report["devices"][0]["ports"]
    if len(ports) != 1:
        raise ValueError("Kein eindeutiger serieller Anschluss am XN300.")
    if not ports[0]["accessible"]:
        raise ValueError("Keine Zugriffsrechte für den seriellen XN300-Anschluss.")
    return ports[0]["path"]


def verify_port(port, device):
    # Nach dem Öffnen die Zuordnung erneut prüfen. Beim Abziehen kann Linux
    # denselben TTY-Namen bereits einem anderen Gerät zugewiesen haben.
    number = os.fstat(port.fileno()).st_rdev
    sys_device = Path(f"/sys/dev/char/{os.major(number)}:{os.minor(number)}").resolve(strict=True)
    gateway = USB_ROOT / device["location"]
    if (gateway.resolve(strict=True) not in sys_device.parents or usb_id(gateway) != USB_ID
            or (gateway / "devnum").read_text().strip() != device["number"]):
        raise ValueError("USB-Zuordnung hat sich geändert. Test abgebrochen.")


def serial_port(path):
    import serial
    port = serial.Serial(port=None, baudrate=38400, bytesize=8, parity="N", stopbits=1,
                         timeout=1.0, write_timeout=0.4, exclusive=True)
    port.port = path
    port.dtr = False
    port.rts = True
    return port


def exchange(port):
    """Ein Starttelegramm, keine Wiederholung oder Auswertung als Prozessdaten."""
    port.reset_input_buffer()
    if port.write(ONLINE_REQUEST) != len(ONLINE_REQUEST):
        raise OSError("Unvollständige Übertragung.")
    reply = bytearray(port.read(1))
    # Der Einzeltest zeichnet auch unvollständige und fremde Antworten auf.
    port.timeout = 0.1
    deadline = time.monotonic() + 0.8
    while 0 < len(reply) < MAX_REPLY and time.monotonic() < deadline:
        data = port.read(min(MAX_REPLY - len(reply), max(1, port.in_waiting)))
        if not data:
            break
        reply.extend(data)
    state = "unverified" if reply else "timeout"
    if reply == ONLINE_REQUEST:
        state = "echo"
    elif len(reply) == MAX_REPLY or time.monotonic() >= deadline:
        state = "limit"
    return {"state": state, "receivedHex": reply.hex(" "), "ioConfirmed": False}


def read_frame(port, command):
    if port.write(command) != len(command):
        raise OSError("Unvollständige Anfrage.")
    prefix = port.read(2)
    if not prefix:
        raise TimeoutError("Keine EasyCom-Antwort innerhalb des Zeitlimits.")
    if len(prefix) != 2 or prefix[0] != 0x65 or prefix[1] < 4:
        raise ValueError("Keine vollständige EasyCom-Antwort.")
    frame = prefix + port.read(prefix[1])
    if len(frame) != prefix[1] + 2:
        raise ValueError("Unvollständiger EasyCom-Block.")
    if crc16(frame[1:-2]) != int.from_bytes(frame[-2:], "little") or frame[2] != 0:
        raise ValueError("Ungültige USB-Prüfsumme oder Gateway-Fehler.")
    return frame


def read_station(port, plan):
    # Der gesamte Durchlauf belegt den Port exklusiv. Ein SSH-Aufruf genügt
    # auch bei vielen Modulen. Die vollständige Prüfung erfolgt in Node-RED.
    blocks = {}
    deadline = time.monotonic() + 8

    def read(key):
        if time.monotonic() > deadline:
            raise TimeoutError("Zeitlimit beim Lesen der Station.")
        command = bytes.fromhex(plan[key])
        frame = read_frame(port, command)
        replies = [frame.hex()]
        if frame[3]:
            if command[4] != 0x31 or frame[3] > 10:
                raise ValueError("Unerwartete Fortsetzung.")
            continuation = bytes.fromhex(plan[key + "Next"])
            for left in reversed(range(frame[3])):
                frame = read_frame(port, continuation)
                if frame[3] != left:
                    raise ValueError("Fehlender Konfigurationsblock.")
                replies.append(frame.hex())
        blocks[key] = replies
        return bytes.fromhex(replies[0])[4:-2]

    port.reset_input_buffer()
    if read("type") != bytes.fromhex("80 71"):
        raise ValueError("Kein XN-312-GW-CAN.")
    actual = read("actual")
    if len(actual) < 32 or actual[8] > 32:
        raise ValueError("Unbekannte Stationsgröße.")
    count = actual[8]
    read("project")
    if "base" in plan:
        for key in ("base", "version", "name", "hardware", "software", "serial",
                    "vendor", "product", "guard", "factor", "heartbeat", "sync", "emcy"):
            read(key)
        for slot in range(1, count + 1):
            read("params" + str(slot))
    read("status")
    read("error")
    read("moduleCount")
    for slot in range(1, count + 1):
        read("id" + str(slot))
        read("io" + str(slot))
    if "base" in plan:
        info = read("ai0")
        # Nicht belegte Objektgruppen melden 32 04.
        if len(info) in (13, 14):
            size = int.from_bytes(info[12:], "little")
            if size > 254:
                raise ValueError("Zu viele Kanäle.")
            read("interrupts")
            for i in range(1, size + 1):
                for param in ("trigger", "upper", "lower", "delta", "negative", "positive"):
                    read(param + str(i))
        modules = b"".join(bytes.fromhex(r)[4:-2] for r in blocks["actual"])
        analog = 0
        for pos in range(32, len(modules), 24):
            if modules[pos:pos + 2] == bytes.fromhex("48 1f"):
                analog += 1
                read("mode" + str(analog))
                for i in range(1, 7):
                    read("filter" + str(i) + "_" + str(analog))
    read("check")
    return {"blocks": blocks, "state": "read"}


def crc16(data):
    value = 0
    for byte in data:
        value ^= byte
        for _ in range(8):
            value = (value >> 1) ^ (0xa001 if value & 1 else 0)
    return value


def same_configuration(frames, expected):
    value = b"".join(bytes.fromhex(f)[4:-2] for f in frames)
    stored = bytes.fromhex(expected)
    # Der Lesezähler und die davon abhängige Prüfsumme sind variabel.
    return (len(value) >= 32 and int.from_bytes(value[:2], "little") == len(value)
            and crc16(value[4:]) == int.from_bytes(value[2:4], "little")
            and value[:2] == stored[:2] and value[4:11] == stored[4:11]
            and value[12:] == stored[12:])


def read_transition(read, previous, expected):
    """Nur alte, gültige Rücklesungen kurz abwarten. Nie erneut schreiben."""
    value = read()
    for _ in range(3):
        if value == expected or value != previous:
            break
        time.sleep(0.025)
        value = read()
    return value


def finish_test(turn_off, stop, outputs, active, previous, diagnostics=None):
    # Auch bei fehlender Aus-Quittung einmal Stopp anfordern. Für eine
    # Bestätigung müssen wir danach beide Zustände unabhängig zurücklesen.
    phase = "off"
    cleared = False
    stopped = False
    try:
        try:
            if turn_off:
                turn_off()
            phase = "offRead"
            cleared = read_transition(outputs, previous, 0) == 0
        except (ValueError, OSError):
            pass
    finally:
        if diagnostics is not None:
            diagnostics["offBeforeStop"] = cleared
        try:
            stop()
            stopped = True
        except (ValueError, OSError):
            pass
    if not stopped:
        return "stop"
    try:
        if read_transition(active, True, False):
            return "modeRead"
    except (ValueError, OSError):
        return "modeRead"
    try:
        if outputs() != 0:
            return "finalRead"
    except (ValueError, OSError):
        return "finalRead"
    return None if cleared else phase


def probe(expected, plan=None):
    report = discover()
    # Nur die zuvor geprüfte physische USB-Buchse berücksichtigen. Nach dem
    # Umstecken können andere Geräte denselben seriellen Namen erhalten.
    location = expected.partition(":")[0]
    matches = [item for item in report["devices"] if item["location"] == location]
    if len(matches) != 1:
        raise ValueError("USB-Anschluss nicht mehr eindeutig. Bitte neu suchen.")
    report["devices"] = matches
    path = single_port(report)
    device = report["devices"][0]
    identity = f'{device["location"]}:{device["number"]}:{path}'
    if identity != expected and not (plan and expected == location):
        raise ValueError("USB-Gerät hat sich geändert. Bitte neu suchen.")
    with serial_port(path) as port:
        verify_port(port, device)
        reply = read_station(port, plan) if plan else exchange(port)
        verify_port(port, device)
        return {**report, **reply}


def self_test():
    """Die serielle Übertragung mit einer virtuellen Gegenstelle prüfen."""
    from concurrent.futures import ThreadPoolExecutor
    import pty
    import select

    master, slave = pty.openpty()

    def answer():
        if not select.select([master], [], [], 1.5)[0]:
            raise TimeoutError("Keine Anfrage am virtuellen Anschluss.")
        if os.read(master, 64) != bytes.fromhex("45 07 00 00 80 00 00 00 5f"):
            raise ValueError("Die virtuelle Anfrage weicht vom Mitschnitt ab.")
        os.write(master, b"TEST")

    try:
        with serial_port(os.ttyname(slave)) as port, ThreadPoolExecutor(1) as pool:
            peer = pool.submit(answer)
            reply = exchange(port)
            peer.result()
            if reply["receivedHex"] != b"TEST".hex(" "):
                raise ValueError("Virtuelle Antwort fehlerhaft.")
    finally:
        os.close(slave)
        os.close(master)
    return {"state": "simulated", "ioConfirmed": False, "bytesSent": len(ONLINE_REQUEST)}


if __name__ == "__main__":
    try:
        if "request" in globals():
            sys.argv = [sys.argv[0], request["action"]]
            if request.get("identity"):
                sys.argv.append(request["identity"])
        if sys.argv[1:] == ["scan"]:
            result = discover()
        elif sys.argv[1:] == ["selftest"]:
            result = self_test()
        elif len(sys.argv) == 3 and sys.argv[1] == "station" and "request" in globals():
            result = probe(sys.argv[2], request["plan"])
        elif len(sys.argv) == 3 and sys.argv[1] == "probe":
            result = probe(sys.argv[2])
        else:
            sys.exit("Erlaubt sind scan, selftest und probe mit geprüfter Gerätekennung.")
    except (ValueError, OSError, ImportError, KeyError) as error:
        result = {"error": str(error), "ioConfirmed": False}
    print(json.dumps(result))
