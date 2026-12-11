import fcntl
import runpy
import socket
import tempfile
import unittest
from pathlib import Path

helper = runpy.run_path(str(Path(__file__).resolve().parents[2] / 'tools/homematic/reboot-homepc-hap.py'))
control = helper['control']


class RestartControlTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.commands = []

    def request(self, op):
        self.commands.append(op)
        return 1, bytes(4) + socket.inet_aton('192.168.0.149') + bytes(4)

    def call(self, action):
        return control(action, self.directory, self.request)

    def test_manual_works_when_auto_disabled_and_shares_cooldown(self):
        self.assertTrue(self.call('status')['enabled'])
        self.call('disable')
        self.assertFalse(self.call('auto')['enabled'])
        self.assertEqual(self.commands, [])
        self.assertEqual(self.call('manual')['last']['code'], 'confirmed')
        self.call('enable')
        self.assertTrue(self.call('auto')['notice'])
        self.assertTrue(self.call('manual')['notice'])
        self.assertEqual(self.commands, [b'n', b'R'])
        self.assertEqual(self.call('status')['last']['source'], 'manual')

    def test_missing_lan_and_wrong_gateway_allow_another_check(self):
        def offline(_):
            raise TimeoutError()
        for request in (offline, lambda _: (1, bytes(12))):
            state = control('auto', self.directory, request)
            self.assertEqual(state['last']['code'], 'preflight')
            self.assertEqual(state['retryAt'], 0)
        self.assertEqual(self.call('auto')['last']['source'], 'auto')
        self.assertEqual(self.commands, [b'n', b'R'])

    def test_lost_confirmation_and_legacy_timestamp_block_resend(self):
        def lose_reply(op):
            if op == b'R':
                raise TimeoutError()
            return self.request(op)
        self.assertEqual(control('manual', self.directory, lose_reply)['last']['code'], 'unconfirmed')
        (self.directory / 'hap-restart-control.json').unlink()
        state = self.call('auto')
        self.assertIsNone(state['last'])
        self.assertEqual(state['retryAt'] - state['commandAt'], 3600000)
        self.assertEqual(self.commands, [b'n'])

    def test_busy_process_does_not_send_another_command(self):
        with (self.directory/'hap-reboot.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertTrue(self.call('manual')['notice'])
            self.assertEqual(self.commands, [])
