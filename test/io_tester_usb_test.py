"""Kein Zugriff auf den Systembus. Die USB-Verzeichnisse entstehen im Test."""
from pathlib import Path
import os
import pty
import select
import tempfile
import threading
import unittest
from unittest.mock import call, patch

import xn300_usb as usb


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.dev = self.root / "dev"
        self.dev.mkdir()

    def add_device(self, name, product="3100"):
        device = self.root / name
        device.mkdir()
        (device / "devnum").write_text("12")
        (device / "idVendor").write_text("188a\n")
        (device / "idProduct").write_text(product)
        return device

    def test_only_exact_ids_and_no_stale_ports(self):
        self.add_device("1-1", "3101")
        self.add_device("1-2").joinpath("idVendor").unlink()
        self.assertEqual(usb.discover(self.root, self.dev)["devices"], [])
        gateway = self.add_device("2-1.3")
        interface = gateway / "2-1.3:1.0"
        (interface / "tty" / "ttyACM5").mkdir(parents=True)
        (interface / "driver").symlink_to("/test/cdc_acm")
        port = self.dev / "ttyACM5"
        port.touch()
        result = usb.discover(self.root, self.dev)
        self.assertFalse(result["ioConfirmed"])
        self.assertEqual(result["devices"], [{"location": "2-1.3", "number": "12", "drivers": ["cdc_acm"],
                         "ports": [{"path": str(port), "accessible": True}]}])
        (gateway / "idProduct").unlink()
        self.assertEqual(usb.discover(self.root, self.dev)["devices"], [])

    def test_detects_gateway_without_tty_and_multiple_gateways(self):
        with self.assertRaisesRegex(ValueError, "Kein XN300"):
            usb.single_port(usb.discover(self.root, self.dev))
        self.add_device("1-2")
        with self.assertRaisesRegex(ValueError, "eindeutiger"):
            usb.single_port(usb.discover(self.root, self.dev))
        self.add_device("1-3")
        result = usb.discover(self.root, self.dev)
        self.assertEqual(len(result["devices"]), 2)
        self.assertTrue(all(not row["ports"] for row in result["devices"]))
        with self.assertRaisesRegex(ValueError, "nur ein"):
            usb.single_port(result)


class SerialTests(unittest.TestCase):
    def setUp(self):
        self.master, self.slave = pty.openpty()
        self.addCleanup(os.close, self.master)
        self.addCleanup(os.close, self.slave)
        self.path = os.ttyname(self.slave)

    def test_request_on_virtual_com(self):
        # Bytes aus dem getrennten Versuch mit XN300-Assist, Antwort rein synthetisch.
        observed = bytes.fromhex("45 07 00 00 80 00 00 00 5f")
        requests = []

        def answer():
            if select.select([self.master], [], [], 1.5)[0]:
                requests.append(os.read(self.master, 64))
                os.write(self.master, b"\x00\x9c")
                usb.time.sleep(0.02)
                os.write(self.master, b"\x02")

        with usb.serial_port(self.path) as port:
            self.assertEqual((port.baudrate, port.bytesize, port.parity, port.stopbits), (38400, 8, "N", 1))
            self.assertFalse(port.dtr)
            self.assertTrue(port.rts)
            receiver = threading.Thread(target=answer)
            receiver.start()
            reply = usb.exchange(port)
            receiver.join()
        self.assertEqual(requests, [observed])
        self.assertFalse(select.select([self.master], [], [], 0.02)[0])
        self.assertEqual(reply, {"state": "unverified", "receivedHex": "00 9c 02", "ioConfirmed": False})

    def test_timeout_and_echo_do_not_confirm_io(self):
        with usb.serial_port(self.path) as port:
            port.timeout = 0.04
            result = usb.exchange(port)
            self.assertEqual(result["state"], "timeout")
            self.assertFalse(result["ioConfirmed"])
            with patch.object(port, "read", side_effect=[usb.ONLINE_REQUEST[:1], usb.ONLINE_REQUEST[1:], b""]):
                self.assertEqual(usb.exchange(port)["state"], "echo")

    def test_reconnected_gateway_is_rejected_before_open(self):
        report = {"devices": [{"location": "1-1", "number": "9",
                  "ports": [{"path": self.path, "accessible": True}]}]}
        with patch.object(usb, "discover", return_value=report), patch.object(usb, "serial_port") as open_port:
            with self.assertRaisesRegex(ValueError, "geändert"):
                usb.probe("1-1:8:" + self.path)
            open_port.assert_not_called()

    def test_no_write_to_an_unrelated_tty(self):
        report = {"devices": [{"location": "0-0", "number": "2", "ports": [{"path": self.path, "accessible": True}]}]}
        with patch.object(usb, "discover", return_value=report):
            with self.assertRaises((ValueError, FileNotFoundError)):
                usb.probe("0-0:2:" + self.path)
        self.assertFalse(select.select([self.master], [], [], 0.03)[0])

    def test_select_only_the_confirmed_port_even_with_two_gateways(self):
        first = {"location": "1-1", "number": "5", "ports": [{"path": "/dev/ttyACM9", "accessible": True}]}
        second = {"location": "1-2", "number": "6", "ports": [{"path": self.path, "accessible": True}]}
        with patch.object(usb, "discover", return_value={"devices": [first, second]}), \
                patch.object(usb, "serial_port") as open_port, patch.object(usb, "verify_port") as verify, \
                patch.object(usb, "exchange", return_value={"state": "timeout"}):
            report = usb.probe("1-2:6:" + self.path)
            self.assertEqual(report["devices"], [second])
            open_port.assert_called_once_with(self.path)
            selected = call(open_port.return_value.__enter__.return_value, second)
            self.assertEqual(verify.call_args_list, [selected, selected])


if __name__ == "__main__":
    unittest.main()
