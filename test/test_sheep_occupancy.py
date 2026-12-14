import hashlib
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'nodes'))
import sheep_occupancy as counter


class StallOccupancy(unittest.TestCase):
    def test_flip_zoom_and_crop_edges(self):
        import cv2
        import numpy as np
        jpeg = cv2.imencode('.jpg', np.zeros((360, 640, 3), dtype=np.uint8))[1].tobytes()
        first = [(.8, [.1, .2, .4, .6])]
        flipped = [(.7, [.6, .2, .9, .6])]
        with patch.object(counter, 'detect_view', side_effect=[
            first, flipped, first+[(.6, [.8, .2, 1, .6])], [(.8, [0, .1, .2, .6])]+first
        ]):
            normal, mirror, left, right = counter.count_views(jpeg)
        self.assertEqual(normal[0][1], mirror[0][1])
        self.assertEqual(len(left), 1)
        self.assertEqual(len(right), 1)
        self.assertAlmostEqual(left[0][1][0], .06344, places=5)
        self.assertAlmostEqual(right[0][1][0], .42906, places=5)

    def test_existing_images_not_reprocessed(self):
        with tempfile.TemporaryDirectory() as name:
            folder = Path(name)
            with sqlite3.connect(folder/'herdenbuch.sqlite') as db, sqlite3.connect(folder/'stallbilder.sqlite') as photos:
                db.execute('CREATE TABLE stall_attempt(id INTEGER PRIMARY KEY,digest TEXT,source TEXT,detected INTEGER,observed TEXT,received TEXT)')
                photos.execute('CREATE TABLE image(digest TEXT PRIMARY KEY,jpeg BLOB)')
                for i,source in enumerate(['Videobild','Reolink','Vergleichsfoto']):
                    data = bytes([i])
                    digest = hashlib.sha256(data).hexdigest()
                    db.execute('INSERT INTO stall_attempt VALUES(?,?,?,0,NULL,?)',(i,digest,source,str(i)))
                    photos.execute('INSERT INTO image VALUES(?,?)',(digest,data))
            with patch.object(counter, 'count_views', return_value=[]) as detect:
                counter.update(folder, limit=1)
                detect.assert_called_once_with(bytes([1]))
                counter.update(folder)
                counter.update(folder)
                self.assertEqual(detect.call_count, 2)

    def test_detail_tiles_have_only_two_votes_and_reject_cut_borders(self):
        import numpy as np
        image = np.zeros((1080, 1920, 3), dtype=np.uint8)
        whole = (.88, [.3, .2, .7, .8])
        cut = (.91, [0, 0, 1, 1])
        with patch.object(counter, 'detect_view', return_value=[whole, cut]) as detect:
            normal, mirrored = counter.detail_views(image)
        self.assertEqual(detect.call_count, 12)
        self.assertEqual(normal, mirrored)
        self.assertEqual(len(normal), 6)
        self.assertAlmostEqual(normal[-1][1][0], 1-.7*round(1920*.48)/1920, places=5)
        self.assertAlmostEqual(normal[-1][1][1], 1-.8*round(1080*.68)/1080, places=5)

    def test_shadow_views_reject_interior_edges_and_preserve_image_border(self):
        import numpy as np
        hit = (.6, [0, .2, .4, .6])
        mirror = (.6, [.6, .2, 1, .6])
        cut = (.8, [.3, 0, .8, .4])
        with patch.object(counter, 'detect_view', side_effect=[[hit, cut], [mirror, cut]]):
            a, b = counter.shadow_views(np.zeros((1080, 1920, 3), dtype=np.uint8))
        self.assertEqual(len(a), 1)
        self.assertEqual(a, b)
        self.assertEqual(a[0][1][0], 0)
