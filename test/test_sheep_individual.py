"""Conservative screening of individual camera detections."""
import io
import json
from PIL import Image
from pathlib import Path
import runpy
import sys
import unittest

nodes = Path(__file__).resolve().parents[1] / 'nodes'
sys.path.insert(0,str(nodes))
camera = runpy.run_path(str(nodes/'sheep-camera.py'))
individual_notes = camera['individual_notes']


class IndividualCrop(unittest.TestCase):
    def test_overlap_size_and_confidence(self):
        hits=[(.92,[.02,.1,.23,.55]),(.85,[.32,.1,.65,.6]),(.91,[.40,.2,.61,.52]),
              (.4,[.7,.1,.94,.6]),(.90,[.8,.72,.82,.77])]
        notes=individual_notes([(score,json.dumps(box)) for score,box in hits],640,360)
        self.assertEqual(notes[0],'Einzelausschnitt')
        self.assertEqual(notes[1:3],['Überlagerung mit anderem Tier']*2)
        self.assertEqual(notes[3:],['Einzeltier nicht sicher abgrenzbar']*2)


    def test_description_uses_pixels_from_each_box(self):
        image = Image.new('L', (100, 40), 220)
        image.paste(40, (50, 0, 100, 40))
        jpeg = io.BytesIO()
        image.save(jpeg, 'JPEG')
        values = camera['crop_appearances'](jpeg.getvalue(), ['[0,0,0.4,1]', '[0.6,0,1,1]'])
        self.assertIn('links', values[0])
        self.assertIn('Ausschnittmitte hell', values[0])
        self.assertIn('rechts', values[1])
        self.assertIn('Ausschnittmitte dunkel', values[1])
