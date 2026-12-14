from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'nodes'))
from sheep_live import video_window


class VideoWindow(unittest.TestCase):
    def test_only_unique_nested_surface_with_exact_geometry(self):
        child = '        0x800172 (has no name): ()  1030x602+270+94  +270+94\n'
        region = (270, 94, 1030, 602)
        self.assertEqual(video_window(child, *region), 0x800172)
        for tree in [child[3:], child+child, child.replace('602', '605'), child.replace('270', '269')]:
            with self.assertRaises(ValueError):
                video_window(tree, *region)
