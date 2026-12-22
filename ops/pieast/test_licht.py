import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
import sichern


class Light(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.light = sichern.LightStatus(self.directory)
        self.events = []

    def send(self, code, age=0, boot='boot_a'):
        sample = {'code': code, 'attempts': 2, 'reason': 'exit', 'checked': 400 - age}
        data = dict(uptime=400, watch=sample)
        self.light.record(data, boot, lambda _, msg:self.events.append(msg))
        return json.loads(self.light.path.read_text())

    def test_outage_and_return(self):
        last = self.send('ok',50)['lastOk']
        self.send('retry')
        self.assertIn('zwei Startversuchen',self.send('reboot')['message'])
        self.light = sichern.LightStatus(self.directory)
        self.assertEqual(self.send('boot',boot='boot_b')['lastOk'],last)
        self.send('manual',boot='boot_b')
        self.assertIn('manuell neu starten',self.send('manual',620,boot='boot_b')['message'])
        self.assertEqual(len(self.events),5)
        self.assertEqual(self.send('ok',boot='boot_b')['code'],'ok')
        self.assertEqual(len(self.events),6)

    def test_old_watch(self):
        self.assertEqual(self.send('ok',200)['code'],'unknown')
        self.assertEqual(self.send('ok',-15)['code'],'unknown')
        self.assertEqual(self.send('reboot',100)['code'],'manual')

    def test_no_status(self):
        self.assertEqual(sichern.watch_status(dict(uptime=32,watch=None))[0],'boot')
        self.assertEqual(sichern.watch_status(dict(uptime=300,watch=None))[0],'unknown')
        self.assertEqual(self.send('missing')['code'],'missing')

    def test_foreign_content(self):
        self.assertEqual(self.send('bogus')['code'],'unknown')
        self.assertNotIn('bogus',self.light.path.read_text())
