from pathlib import Path
import sys
import unittest
import cv2
import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'nodes'))
import sheep_details as detail


class HDDetails(unittest.TestCase):
    def test_paired_ridges_and_tags(self):
        image=np.full((1080,1920,3),55,dtype=np.uint8)
        for side in (-1,1):
            cv2.circle(image,(800+side*40,500),6,(0,210,220),-1)
        self.assertEqual(detail.horn_pairs(image),[])
        for side in (-1,1):
            cv2.line(image,(800+side*14,466),(800+side*53,446),(190,190,190),7)
        self.assertEqual(len(detail.horn_pairs(image)),1)
        image[:,800:]=55
        self.assertEqual(detail.horn_pairs(image),[])

    def test_crop_and_sharpness(self):
        image=np.full((360,640,3),80,dtype=np.uint8)
        self.assertIsNone(detail.sample_area(image,[0,0,.01,.01]))
        self.assertEqual(len(detail.sample_area(image,[0,0,.1,.1])),768)
        self.assertEqual(np.max(detail.sharpness(image)),0)

    def test_timeline_crops_reject_decoding_artifacts(self):
        image = np.random.default_rng(42).integers(10, 170, (240, 680, 3), dtype=np.uint8)
        box = [0, 0, 1, 1]
        jpeg, shape = detail.level_crop(image, box, True)
        preview = cv2.imdecode(np.frombuffer(jpeg, np.uint8), 1)
        self.assertEqual(preview.shape[1], 480)
        self.assertGreater(shape['edges'], 0)
        self.assertIsNone(detail.level_crop(image, box, False)[1])
        for color in [(255, 255, 255), (0, 135, 0), (0, 0, 0)]:
            image[:] = color
            self.assertEqual(detail.level_crop(image, box, True), (None, None))
