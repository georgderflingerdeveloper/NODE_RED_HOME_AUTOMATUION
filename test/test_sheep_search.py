import hashlib
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'nodes'))
import sheep_search as worker


class SearchTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name)/'counts.sqlite'
        self.cache = sqlite3.connect(path)
        self.addCleanup(self.cache.close)
        self.db.execute('ATTACH DATABASE ? AS stored', (str(path),))
        self.db.executescript("""
            CREATE TABLE stall_attempt(id INTEGER PRIMARY KEY, digest TEXT, width INTEGER,
                source TEXT, detected INTEGER, observed TEXT, received TEXT);
            CREATE INDEX stall_count_time ON stall_attempt(coalesce(observed,received) DESC,id DESC);
            CREATE TABLE stall_clip_sample(frame INTEGER, clip INTEGER, offset_ms INTEGER);
            CREATE TABLE image(digest TEXT PRIMARY KEY, jpeg BLOB);
            CREATE TABLE stored.views_v1(digest TEXT PRIMARY KEY, views TEXT);
            CREATE TABLE stored.counts_v1(digest TEXT PRIMARY KEY);
            CREATE TABLE stored.search_views(digest TEXT PRIMARY KEY, checked INTEGER, views TEXT);
            CREATE TABLE stored.search_run(id INTEGER PRIMARY KEY, checked INTEGER, due INTEGER, scanned INTEGER, failed INTEGER);
            CREATE TABLE stored.count_status(id INTEGER PRIMARY KEY, result TEXT);
            INSERT INTO stored.count_status VALUES(1,'{"search":{"recent":{"target":25,"repeated":false}}}');
        """)
        self.now = 36001

    def add(self, index, clip, offset, hour='09', source='Videobild'):
        data = bytes([index])
        key = hashlib.sha256(data).hexdigest()
        self.db.execute('INSERT INTO stall_attempt VALUES(?,?,3840,?,10,?,NULL)',
                        (index, key, source, '1970-01-01T'+hour+':30:00.000Z'))
        self.db.execute('INSERT INTO stall_clip_sample VALUES(?,?,?)', (index, clip, offset))
        self.db.execute('INSERT INTO image VALUES(?,?)', (key, data))
        self.db.execute("INSERT INTO stored.views_v1 VALUES(?,'[]')", (key,))
        self.db.execute('INSERT INTO stored.counts_v1 VALUES(?)', (key,))
        self.db.commit()
        return key

    def test_runs_once_per_slot_with_jitter_and_skips_checked_images(self):
        for i in range(6):
            self.add(i, i//2, (i%2)*1000)
        with patch.object(worker, 'extra_views', return_value=[[], []]) as detect:
            for delta, calls in [(0, 4), (60, 4), (240, 4), (299, 6), (600, 6)]:
                worker.search(self.db, self.db, self.cache, None, self.now+delta)
                self.assertEqual(detect.call_count, calls)
        self.assertEqual(self.db.execute('SELECT count(*) FROM stored.counts_v1').fetchone()[0], 0)
        self.assertEqual(self.db.execute('SELECT count(*) FROM stored.search_views').fetchone()[0], 6)

    def test_priority_and_pause(self):
        control = {self.add(i, 2, i*1000, '05') for i in [0, 1]}
        current = {self.add(i, 3, i*1000) for i in [2, 3]}
        self.add(4, 3, 9000)
        self.add(5, 3, 9500)
        self.add(6, 3, 11000, source='Handyvideobild')
        self.add(7, 4, 10000)
        request = {'recent': {'target': 25, 'repeated': False},
                   'control': {'target': 25, 'gap': 4, 'from': '1970-01-01T05', 'to': '1970-01-01T06'}}
        self.assertEqual(set(worker.select_frames(self.db, request, self.now)), control | current)
        request['recent']['repeated'] = True
        self.assertEqual(set(worker.select_frames(self.db, request, self.now)), control)
        request['control']['gap'] = 0
        self.assertEqual(worker.select_frames(self.db, request, self.now), [])

    def test_unreadable_picture_does_not_block_next_pair_or_remove_cached_count(self):
        key = self.add(1, 5, 0)
        self.add(2, 5, 1200)
        self.db.execute('DELETE FROM image WHERE digest=?', (key,))
        self.db.commit()
        with patch.object(worker, 'extra_views', return_value=[[], []]) as detect:
            worker.search(self.db, self.db, self.cache, None, self.now)
            self.assertEqual(detect.call_count, 1)
        self.assertEqual(self.db.execute('SELECT scanned,failed FROM stored.search_run').fetchone(), (1, 1))
        self.assertEqual(self.db.execute('SELECT digest FROM stored.counts_v1').fetchone(), (key,))
        request = {'recent': {'target': 25, 'repeated': False}}
        self.assertEqual(worker.select_frames(self.db, request, self.now+300), [])
        self.assertEqual(worker.select_frames(self.db, request, self.now+3600), [key])

    def test_exposures_map_back_to_the_same_position_and_reject_edges(self):
        import cv2
        import numpy as np
        data = cv2.imencode('.jpg', np.zeros((360, 640, 3), dtype=np.uint8))[1].tobytes()
        def detect(image, **kwargs):
            return [(.6, [.2, .2, .8, .8]), (.9, [0, .1, .6, .9])]
        first, second = worker.extra_views(data, detect)
        self.assertEqual(len(first), 3)
        self.assertEqual(first, second)
        self.assertAlmostEqual(first[0][1][0], .08)
