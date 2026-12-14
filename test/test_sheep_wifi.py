"""Simulate NetworkManager and the independent timer. No radio changes during tests."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'nodes'))
import sheep_wifi as wifi


class Visits(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.enterContext(patch.dict(os.environ, XDG_RUNTIME_DIR=self.home.name))
        self.state = wifi.HOME_PROFILE
        self.commands = []
        self.failure = ''
        self.enterContext(patch.object(wifi, 'command', self.command))
        self.enterContext(patch.object(wifi.time,'sleep'))

    def command(self, *args, timeout=5):
        self.commands.append(args)
        code, result = 0, b''
        if args[:2] == ('nmcli', '-g'):
            result = self.state.encode()
        elif args[:2] == ('nmcli', '--show-secrets'):
            result = b'' if self.failure == 'key' else os.urandom(16).hex().encode()
        elif args[0] == 'systemd-run':
            code = int(self.failure == 'guard')
        elif args[:2] == ('nmcli', '--wait'):
            profile = args[args.index('id')+1]
            code = int(profile == self.failure)
            if code == 0:
                self.state = profile
        return subprocess.CompletedProcess(args, code, stdout=result)

    def test_return_after_snapshot_exception(self):
        with self.assertRaises(ValueError), wifi.visit():
            self.assertEqual(self.state, wifi.CAMERA_PROFILE)
            raise ValueError()
        self.assertEqual(self.state, wifi.HOME_PROFILE)
        self.assertTrue(any(c[0]=='systemctl' for c in self.commands))

    def test_no_switch_without_key_or_guard(self):
        for self.failure in ('key', 'guard'):
            with self.assertRaises(wifi.WifiError), wifi.visit():
                self.fail('unexpected connection')
            self.assertFalse(any(c[:2]==('nmcli','--wait') for c in self.commands))

    def test_failed_camera_login_returns_home(self):
        self.failure = wifi.CAMERA_PROFILE
        with self.assertRaises(wifi.WifiError), wifi.visit():
            self.fail('unexpected connection')
        self.assertEqual(self.state,wifi.HOME_PROFILE)
        joins=[c for c in self.commands if wifi.CAMERA_PROFILE in c and c[:2]==('nmcli','--wait')]
        self.assertEqual([c[2] for c in joins],['75','75'])
        self.assertTrue(any(wifi.HOME_PROFILE in c and c[:2]==('nmcli','--wait') for c in self.commands))
        self.assertTrue(any('--on-active=200s' in c for c in self.commands))

    def test_independent_timer_remains_on_failed_return(self):
        self.failure = wifi.HOME_PROFILE
        with wifi.visit():
            self.assertEqual(self.state, wifi.CAMERA_PROFILE)
        self.assertTrue(any(c[0]=='systemd-run' for c in self.commands))
        self.assertFalse(any(c[0]=='systemctl' for c in self.commands))


if __name__ == '__main__':
    unittest.main()
