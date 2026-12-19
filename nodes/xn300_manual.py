"""Überwachter USB-Handbetrieb. Läuft im selben Prozess wie xn300_usb."""
import json
import os
import select
import signal
import sys
import time


WATCHDOG_SECONDS = 5
CHECK_INTERVAL = 0.25
STATION_INTERVAL = 1
FRAME_GAP = 0.002
CHECK_DUE = object()


def next_instruction(deadline):
    # Auch ein halbes Paket oder eine abgerissene SSH-Sitzung darf das
    # Rücksetzen nicht unbegrenzt verzögern. Nur ein Auftrag zur Zeit.
    packet = bytearray()
    while len(packet) < 256:
        wait = deadline - time.monotonic()
        if wait <= 0:
            return None
        if not select.select([0], [], [], min(wait, CHECK_INTERVAL))[0]:
            # Ein unvollständiges Paket darf nicht als Lebenszeichen gelten.
            return None if packet or time.monotonic() >= deadline else CHECK_DUE
        piece = os.read(0, 256)
        if not piece:
            return None
        packet.extend(piece)
        if packet.endswith(b"\n"):
            return json.loads(packet)
    raise ValueError("Zu langer Auftrag.")


def report(value):
    print(json.dumps(value), flush=True)


def manual_session(usb, port, settings, blocks, receive=next_instruction, publish=report):
    plan = settings["plan"]
    commands = settings["commands"]
    phase = "start"
    last_reply = 0
    longest_gap = 0
    frames = 0

    def exchange(frame):
        nonlocal last_reply, longest_gap, frames
        # Keine direkt aufeinanderfolgenden Anforderungen an den CDC-Port.
        # Eine späte Antwort abwarten, niemals den Auftrag erneut senden.
        if last_reply:
            delay = FRAME_GAP - (time.monotonic() - last_reply)
            if delay > 0:
                time.sleep(delay)
            longest_gap = max(longest_gap, time.monotonic() - last_reply)
        raw = usb.read_frame(port, bytes.fromhex(frame))
        last_reply = time.monotonic()
        frames += 1
        if raw[2:4] != b"\0\0":
            raise ValueError("Gateway weist Befehl ab.")
        return raw[4:-2]

    def control(frame, code):
        nonlocal phase
        phase = "set" if code == 0x20 else "mode"
        data = exchange(frame)
        if len(data) < 4 or data[2:4] != bytes([code, 0]) or int.from_bytes(data[:2], "little") != len(data):
            raise ValueError("Bestätigung fehlt.")

    def active():
        nonlocal phase
        phase = "status"
        status = exchange(plan["status"])
        if len(status) != 23 or status[:4] != bytes.fromhex("0f001700"):
            raise ValueError("Unbekannter Status.")
        return bool(status[18] & 4)

    def inputs(slot, length):
        nonlocal phase
        phase = "io" + str(slot)
        data = exchange(plan["io" + str(slot)])
        if data[:4] != bytes([length+4, 0, 0x10, 0]) or len(data) != length+4:
            raise ValueError("Unerwartete Prozessdaten.")
        return data[4:]

    def outputs():
        return inputs(3, 1)[0]

    # Der gespeicherte Aufbau und die beiden unmittelbar am Port gelesenen
    # Listen müssen übereinstimmen. Niemals einen fremden Modus übernehmen.
    if (not usb.same_configuration(blocks["actual"], settings["actual"])
            or not usb.same_configuration(blocks["check"], settings["actual"])
            or not usb.same_configuration(blocks["project"], settings["project"])
            or bytes.fromhex(blocks["error"][0])[4:-2] != bytes.fromhex("0d003200011000000900000100")
            or active() or outputs() != 0):
        return {"state": "blocked"}

    def supervise(previous, expected):
        nonlocal phase
        if not active():
            phase = "inactive"
            raise ValueError("Testmodus nicht aktiv.")
        phase = "error"
        if exchange(plan["error"]) != bytes.fromhex("0d003200011000000900000100"):
            phase = "station"
            raise ValueError("Fehlerregister der Station geändert.")
        verify_outputs(previous, expected)

    def verify_outputs(previous, expected):
        nonlocal phase
        if usb.read_transition(outputs, previous, expected) != expected:
            phase = "mismatch"
            raise ValueError("Ausgangsbyte weicht ab.")

    def wait_for_operator():
        # Nur ein echter Auftrag der Bedienoberfläche oder Anwendung erneuert
        # das Zeitfenster. Lokales Nachlesen verlängert es niemals.
        nonlocal phase
        now = time.monotonic()
        deadline = now + WATCHDOG_SECONDS
        next_station_check = now + STATION_INTERVAL
        while time.monotonic() < deadline:
            phase = "client"
            msg = receive(deadline)
            if msg is CHECK_DUE:
                # Kurze Prozessdatenzyklen auch bei schwankender Netzlaufzeit.
                # Status und Fehlerregister nicht mit jedem Takt erneut lesen.
                if time.monotonic() >= next_station_check:
                    supervise(expected, expected)
                    next_station_check = time.monotonic() + STATION_INTERVAL
                else:
                    verify_outputs(expected, expected)
                continue
            if time.monotonic() >= deadline:
                break
            return msg
        phase = "watchdog"
        return None

    wrote_output = False
    expected = 0

    def cycle():
        nonlocal wrote_output, expected, phase
        control(commands["start"], 0x21)
        if not usb.read_transition(active, False, True):
            raise ValueError("Start nicht bestätigt.")
        previous = expected
        while True:
            supervise(previous, expected)
            previous = expected
            digital = [int.from_bytes(inputs(slot, 2), "little") for slot in (1, 2, 5, 6)]
            analog = inputs(4, 20)
            values = [int.from_bytes(analog[i:i+2], "little", signed=True) for i in range(2, 16, 2)]
            phase = "client"
            publish({"state":"active", "mask":expected, "digital":digital, "analog":values,
                     "diagnostic":int.from_bytes(analog[:2], "little"),
                     "wire":int.from_bytes(analog[16:18], "little"),
                     "watchdogSeconds":WATCHDOG_SECONDS})
            msg = wait_for_operator()
            if msg is None:
                return phase
            if msg.get("action") == "stop":
                return
            if msg.get("action") == "read":
                continue
            channel, value = msg.get("channel"), msg.get("value")
            if (msg.get("action") != "set" or type(channel) is not int or
                    not 1 <= channel <= 4 or type(value) is not bool):
                raise ValueError("Ungültiger Kanal.")
            supervise(expected, expected)
            bit = 1 << (channel-1)
            target = expected | bit if value else expected & ~bit
            if target != expected:
                wrote_output = True
                control(commands["masks"][target], 0x20)
                expected = target

    # Der USB-Rechner selbst übernimmt die Rücknahme. Bei Ausfall des
    # Rechners oder des USB-Kabels ist die Rücknahme nicht garantiert.
    port.timeout = 0.4
    reason = None
    issue = None
    try:
        reason = cycle()
    except (ValueError, OSError, TypeError, AttributeError) as error:
        reason = phase
        if isinstance(error, TimeoutError):
            issue = "timeout"
        elif isinstance(error, OSError):
            issue = "transport"
        else:
            issue = "invalid"
    finally:
        # Die Rücknahme darf die erste Fehlerstelle nicht überschreiben.
        diagnostics = {"reason":reason, "issue":issue, "frames":frames,
                       "maxGapMs":round(longest_gap * 1000)}
        turn_off = (lambda: control(commands["masks"][0], 0x20)) if wrote_output else None
        failure = usb.finish_test(turn_off, lambda: control(commands["stop"], 0x21),
                                  outputs, active, expected, diagnostics)
    if failure:
        return {"state":"unknown", "stage":failure, **diagnostics}
    if reason:
        return {"state":"cleared", **diagnostics}
    return {"state":"stopped"}


def manual_main(usb):
    try:
        return run_on_device(usb)
    except (ValueError, OSError, ImportError, KeyError):
        return {"state":"unknown", "stage":"device"}


def run_on_device(usb):
    settings = json.loads(sys.stdin.buffer.readline())
    expected = settings["identity"]
    devices = [d for d in usb.discover()["devices"] if d["location"] == expected.split(":")[0]]
    path = usb.single_port({"devices":devices})
    device = devices[0]
    if expected != f'{device["location"]}:{device["number"]}:{path}':
        return {"state":"blocked"}
    with usb.serial_port(path) as port:
        usb.verify_port(port, device)
        blocks = usb.read_station(port, settings["plan"])["blocks"]
        usb.verify_port(port, device)
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        final = manual_session(usb, port, settings, blocks)
        try:
            usb.verify_port(port, device)
        except (ValueError, OSError):
            return {**final, "state":"unknown", "stage":"device"}
        return final
