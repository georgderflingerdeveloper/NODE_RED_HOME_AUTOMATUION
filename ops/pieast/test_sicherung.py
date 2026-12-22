from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import uuid
import lesen
import sichern


class Sicherung(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.source = self.folder / 'lightlog.txt'
        self.sources = [('Licht', str(self.source), '.vor-neustart')]
        self.log = self.folder / 'PIEAST.log'
        self.connect(str(uuid.uuid4()))

    def connect(self, boot):
        self.archive = sichern.Archive(self.folder)
        self.addCleanup(self.archive.output.close)
        self.archive.accept(dict(boot=boot, uptime=92.87, load='0.5', clock='2026-12-13'))
        self.positions = self.archive.state['positions'].copy()

    def read(self):
        lesen.sample(self.positions, self.sources, self.archive.accept)

    def test_disconnect_and_partial_line(self):
        self.source.write_bytes(b'Ein\nUnvoll')
        self.read()
        boot = self.archive.state['boot']
        self.archive.output.close()
        with self.source.open('ab') as stream:
            stream.write(b'staendig\nAus\n')
        self.connect(boot)
        self.read()
        self.read()
        text = self.log.read_text()
        self.assertEqual(text.count('[Licht] Ein\n'), 1)
        self.assertEqual(text.count('[Licht] Unvollstaendig\n'), 1)
        self.assertEqual(text.count('[Licht] Aus\n'), 1)
        self.assertNotIn('Neustart erkannt', text)

    def test_boot_changes_even_with_same_file_id(self):
        self.source.write_text('Licht an\n')
        self.read()
        self.archive.output.close()
        self.source.write_text('Licht ab\n')
        self.connect(str(uuid.uuid4()))
        self.read()
        self.assertIn('Neustart erkannt', self.log.read_text())
        self.assertIn('Licht ab', self.log.read_text())

    def test_rename_and_truncate(self):
        self.source.write_text('Beginn\n')
        self.read()
        with self.source.open('a') as log:
            log.write('Vor dem Wechsel\n')
        self.source.rename(str(self.source) + '.vor-neustart')
        self.source.write_text('Nach dem Wechsel\n')
        self.read()
        self.source.write_text('Kurz\n')
        self.read()
        for message in ('Beginn', 'Vor dem Wechsel', 'Nach dem Wechsel', 'Kurz'):
            self.assertEqual(self.log.read_text().count(message), 1)

    def test_no_cursor_advance_after_write_error(self):
        self.source.write_text('Nachholen\n')
        with patch.object(self.archive.output.stream, 'write', side_effect=OSError):
            with self.assertRaises(OSError):
                self.read()
        self.assertEqual(self.archive.state['positions'], {})

    def test_rolling_limit(self):
        rotated = sichern.Archive(self.folder, max_bytes=1024, backups=2)
        for i in range(120):
            rotated.write('Licht', f'Schritt {i}')
        rotated.output.close()
        files = list(self.folder.glob('PIEAST.log*'))
        self.assertEqual(len(files), 3)
        self.assertLessEqual(sum(f.stat().st_size for f in files), 3072)
        self.assertIn('Schritt 119', self.log.read_text())

    def test_service_filter(self):
        for event in ('sudo: reboot', 'sshd[2]: session', 'CRON: unrelated'):
            self.assertIsNone(lesen.selected('System', ('Dec 13 16:17:23 pieast ' + event).encode()))
        self.assertIsNone(lesen.selected('Licht', b'Authorization:'))
        self.assertIn('watchdog', lesen.selected('System', b'Dec 13 16:17:23 pieast watchdog[2256]: started'))
        self.assertIn('USB disconnect', lesen.selected('Kernel', b'Dec 13 16:17:55 pieast kernel: USB disconnect'))


if __name__ == '__main__':
    unittest.main()
