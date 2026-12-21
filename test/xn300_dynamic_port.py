"""Simulierter USB-Bus für beliebige digitale Steckplätze."""
import json
import sys
import xn300_usb as usb
from xn300_manual import manual_session, report, output_frame
from xn300_test_port import TestPort


class ModulePort(TestPort):
    def write(self, frame):
        service = frame[9]
        if service not in (0x10, 0x20):
            return super().write(frame)
        slot = frame[11]
        if service == 0x10:
            reply = bytes.fromhex(self.blocks["io"+str(slot)][0])[4:-2]
        else:
            assert self.active and slot in (3, 4, 5, 6, 7, 8, 9)
            size = 2 if slot == 4 else 1
            assert frame[12:16] == bytes([0, size, 0, 255])
            assert len(frame) == 18 + size
            assert usb.crc16(frame[1:-2]) == int.from_bytes(frame[-2:], "little")
            data = bytearray.fromhex(self.blocks["io"+str(slot)][0])
            data[8:8+size] = frame[16:-2]
            self.blocks["io"+str(slot)] = [data.hex()]
            self.commands.append((slot, int.from_bytes(frame[16:-2], "little")))
            if self.fail == "timeout" and self.commands[-1] == (4, 32768):
                return len(frame)
            reply = bytes([4, 0, service, 0])
        data = bytes([0x65, len(reply)+4, 0, 0])+reply
        self.pending = data + usb.crc16(data[1:]).to_bytes(2, "little")
        return len(frame)


# Vergleich gegen XN300-Assist 2.20 am virtuellen COM1, DO1, DO2 und DO16.
assert output_frame(usb, 4, 16, 0x8003) == "451220003400000b00200004000200ff0380310c"
assert output_frame(usb, 4, 16, 0) == "451220003400000b00200004000200ff0000305c"
port = ModulePort(sys.argv[1])
port.blocks = json.loads(sys.stdin.buffer.readline())
settings = json.loads(sys.stdin.buffer.readline())
result = manual_session(usb, port, settings, port.blocks)
assert not port.active and port.commands[-1] == "stop"
for slot in (3, 4, 5, 6, 7, 8, 9):
    assert not any(bytes.fromhex(port.blocks["io"+str(slot)][0])[8:10 if slot==4 else 9])
if port.fail == "timeout":
    assert port.commands.count((4, 32768)) == 1
    assert (3, 0) in port.commands and (4, 0) in port.commands
report(result)
