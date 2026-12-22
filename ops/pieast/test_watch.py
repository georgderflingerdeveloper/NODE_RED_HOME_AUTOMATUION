# -*- coding: utf-8 -*-
from __future__ import print_function
import errno, os, shutil, tempfile, unittest
from types import ModuleType

class Child(object):
    pid = 123
    def __init__(self, value):
        self.value = value
    def poll(self):
        return self.value

class Watch(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder)
        w = self.w = ModuleType('isolated')
        with open(os.path.join(os.path.dirname(__file__), 'pieast-light-watch'),'rb') as script:
            eval(compile(script.read(), 'watch', 'exec'), w.__dict__)
        self.t = 400
        self.actions = []
        self.alive = []
        self.good = True
        self.result = None
        self.device = (1,4)
        w.STATE = self.folder+'/status'
        w.GUARD = self.folder+'/reboot'
        w.RAM = self.folder
        w.uptime = lambda:self.t
        w.light_processes = lambda:self.alive
        w.card = lambda:self.device
        w.log = lambda message:None
        w.prepare_monitor = lambda:None
        w.check_mono_cache = lambda:self.actions.append('cache')
        w.start = self.start
        w.stop = self.stop
        w.heartbeat = lambda device,seconds:self.good
        w.time = type('Clock', (), {'sleep': staticmethod(lambda n:None)})
        class Calls(object):
            CalledProcessError = RuntimeError
            def check_call(inner, args):
                self.assertEqual(args, ['/sbin/shutdown','-r','now'])
                self.actions.append('reboot')
        w.subprocess = Calls()

    def start(self):
        self.actions.append('start')
        if self.result is None:
            self.alive = [(123,456)]
        return Child(self.result)

    def stop(self, before):
        self.assertEqual(before, self.alive)
        self.alive = []
        self.actions.append('stop')

    def test_running(self):
        self.alive = [(123,456)]
        self.w.check()
        self.assertEqual(self.actions, [])
        self.assertEqual(self.w.state()['code'],'ok')

    def test_missing_process(self):
        self.w.check()
        self.assertEqual(self.actions,['cache','start'])
        self.assertEqual(self.w.state()['code'],'ok')

    def test_still_heartbeat(self):
        self.alive = [(123,456)]
        self.w.heartbeat = lambda d,s: bool('start' in self.actions)
        self.w.check()
        self.assertEqual(self.actions,['stop','cache','start'])
        self.assertEqual(self.w.state()['code'],'ok')

    def test_confirm_second_window(self):
        self.alive = [(123,456)]
        self.w.heartbeat = lambda d,s:s==10
        self.w.check()
        self.assertEqual(self.actions,[])

    def test_dies_during_sample(self):
        self.alive = [(7,98)]
        def sample(d,s):
            if s==3:
                self.alive=[]
                return False
            return True
        self.w.heartbeat=sample
        self.w.check()
        self.assertEqual(self.actions,['cache','start'])

    def test_disconnected_do_not_kill(self):
        self.alive = [(123,456)]
        self.device = None
        self.w.check()
        self.assertEqual(self.actions,[])
        self.assertEqual(self.w.state()['code'],'missing')

    def test_changed_device(self):
        self.alive = [(123,456)]
        def unplug(d,s):
            self.device = (1,6)
            return False
        self.w.heartbeat = unplug
        self.w.check()
        self.assertEqual(self.actions,[])

    def test_duplicate(self):
        self.alive = [(123,456),(100,234)]
        self.w.check()
        self.assertEqual(self.actions,[])
        self.assertEqual(self.w.state()['code'],'duplicate')

    def test_persistent_silent(self):
        self.good = False
        self.w.check()
        self.assertEqual(self.actions,['cache','start','stop','start','reboot'])
        self.assertEqual(self.w.state()['reason'],'silent')

    def test_failed_spawn(self):
        def fail():
            self.actions.append('try')
            raise OSError(errno.ENOENT,'test')
        self.w.start=fail
        self.w.check()
        self.assertEqual(self.actions,['cache','try','try','reboot'])

    def test_guard_after_boot_and_rearm(self):
        self.result = -11
        self.w.check()
        self.w.check()
        self.assertEqual(self.actions,['cache','start','start','reboot'])
        self.assertEqual(self.w.state()['reason'],'exit')
        os.unlink(self.w.STATE)
        self.w.check()
        self.w.check()
        self.assertEqual(self.w.state()['code'],'manual')
        self.assertEqual(self.actions,['cache','start','start','reboot','cache','start','start'])
        self.alive = [(789,111)]
        for t in range(400,1000,60):
            self.t=t
            self.w.check()
            self.assertTrue(os.path.isfile(self.w.GUARD))
        self.t = 1000
        self.w.check()
        self.assertFalse(os.path.exists(self.w.GUARD))
        self.assertEqual(self.w.state()['attempts'],0)

    def test_short_lived_success(self):
        for i in range(3):
            self.alive=[]
            self.w.check()
            self.t+=60
        self.assertEqual(self.actions,['cache','start','start','reboot'])

    def test_guard_unwritable(self):
        self.result = 1
        self.w.GUARD += '/missing'
        self.w.check()
        self.assertNotIn('reboot',self.actions)
        self.assertEqual(self.w.state()['code'],'manual')

    def test_lost_check_does_not_clear_guard(self):
        open(self.w.GUARD,'w').close()
        self.alive=[(789,111)]
        self.w.check()
        self.t=1200
        self.w.check()
        self.assertTrue(os.path.isfile(self.w.GUARD))

    def test_probe_never_changes_state(self):
        self.assertEqual(self.w.check(True),1)
        self.alive=[(123,456)]
        self.good=False
        self.assertEqual(self.w.check(True),1)
        self.assertEqual(self.actions,[])
        self.assertFalse(os.path.exists(self.w.STATE))

if __name__=='__main__':
    unittest.main(verbosity=2)
