"""Virtueller serieller Port für die Tests des USB-Handbetriebs."""
from xn300_usb import crc16


class TestPort:
    timeout = 1

    def __init__(self, fail=""):
        self.active = False
        self.value = 0
        self.commands = []
        self.pending = b""
        self.fail = fail
        self.previous_value = None
        self.previous_active = None
        self.on_reads = 0

    def write(self, frame):
        assert crc16(frame[1:-2]) == int.from_bytes(frame[-2:], "little")
        service = frame[9]
        if self.fail == "interrupted" and self.on_reads > 1:
            if service in (0x20, 0x21):
                self.commands.append("stop" if service == 0x21 else "off")
            return len(frame)
        if service == 0x17:
            answer = bytearray.fromhex("0f001700010a0300000000000000000004030200000000")
            active = self.active if self.previous_active is None else self.previous_active
            self.previous_active = None
            if active:
                answer[18] |= 4
        elif service == 0x32:
            answer = bytes.fromhex(self.blocks["error"][0])[4:-2]
            if self.fail == "fault" and self.value:
                answer = answer[:-1] + bytes([1])
        elif service == 0x10:
            slot = frame[11]
            if slot == 3:
                if self.value:
                    self.on_reads += 1
                    if self.fail == "interrupted" and self.on_reads > 1:
                        return len(frame)
                value = self.value if self.previous_value is None else self.previous_value
                self.previous_value = None
                answer = bytes([5, 0, service, 0, value])
            else:
                answer = bytes.fromhex(self.blocks["io"+str(slot)][0])[4:-2]
        else:
            assert service in (0x20, 0x21)
            if service == 0x21:
                self.commands.append("start" if frame[11] else "stop")
                if self.fail == "delayed":
                    self.previous_active = self.active
                self.active = bool(frame[11]) and self.fail != "start"
                if not frame[11] and self.fail == "stop":
                    return len(frame)
                if self.fail == "stuck":
                    self.active = True
            else:
                assert self.active and frame[11] == 3
                self.commands.append("on" if frame[16] else "off")
                if self.fail == "delayed":
                    self.previous_value = self.value
                self.value = frame[16]
                if not self.value and self.fail == "offAck":
                    return len(frame)
                if self.fail == "timeout" and self.value:
                    return len(frame)
                if self.fail == "off" and not self.value:
                    self.value = 1
            answer = bytes([4, 0, service, 0])
        data = bytes([0x65, len(answer)+4, 0, 0]) + answer
        self.pending = data + crc16(data[1:]).to_bytes(2, "little")
        return len(frame)

    def read(self, count):
        data, self.pending = self.pending[:count], self.pending[count:]
        return data
