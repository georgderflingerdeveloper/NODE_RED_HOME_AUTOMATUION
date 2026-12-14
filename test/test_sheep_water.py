"""Small synthetic fixtures exercise uncertain, obscured, low, and wet observations."""
import io
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

from PIL import Image, ImageDraw

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'nodes'))
import sheep_water


class Trough(unittest.TestCase):
    def setUp(self):
        self.directory=Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db=self.enterContext(sqlite3.connect(':memory:'))
        self.db.executescript('CREATE TABLE stall_water_reference(id INTEGER PRIMARY KEY,frame,level,roi); CREATE TABLE stall_attempt(id,digest);')
        self.blobs=self.enterContext(sqlite3.connect(self.directory/'stallbilder.sqlite'))
        self.blobs.execute('CREATE TABLE image(digest,jpeg)')
        self.roi=json.dumps([.25,.25,.75,.75])

    def image(self,color,rim='green',size=128):
        img=Image.new('RGB',(size,size),rim)
        ImageDraw.Draw(img).rectangle([size//4,size//4,size*3//4-1,size*3//4-1],fill=color)
        data=io.BytesIO()
        img.save(data,format='JPEG')
        return data.getvalue()

    def add(self,index,level,color):
        self.db.execute('INSERT INTO stall_water_reference VALUES(?,?,?,?)',(index,index,level,self.roi))
        self.db.execute('INSERT INTO stall_attempt VALUES(?,?)',(index,str(index)))
        self.blobs.execute('INSERT INTO image VALUES(?,?)',(str(index),self.image(color)))
        self.blobs.commit()

    def test_quality_and_visibility(self):
        wet=self.image('blue')
        def check(data,detections):
            return sheep_water.assess(self.db,self.directory,data,detections)[0]
        self.assertEqual(check(wet,[]),'Unklar')
        self.add(1,'Wasser sichtbar','blue')
        self.assertEqual(check(wet,[]),'Unklar')
        self.add(2,'Niedrig oder leer','orange')
        self.assertEqual(check(wet,[]),'Wasser sichtbar')
        self.assertEqual(check(self.image('orange'),[]),'Niedrig oder leer')
        for sample in (self.image('brown'),self.image('blue','white'),self.image('blue',size=24)):
            self.assertEqual(check(sample,[]),'Unklar')
        self.assertEqual(check(wet,[(.9,self.roi)]),'Unklar')
        self.assertEqual(check(wet,None),'Unklar')

    def test_fixed_location_is_independent_of_water_level(self):
        fixed=[.2,.2,.8,.8]
        hit=[(.95,self.roi)]
        result=sheep_water.assess(self.db,self.directory,self.image('blue'),hit,fixed)
        self.assertEqual((result[0],result[2]),('Unklar',1))
        self.add(1,'Wasser sichtbar','blue')
        self.add(2,'Niedrig oder leer','orange')
        self.assertEqual(sheep_water.assess(self.db,self.directory,self.image('blue'),[],fixed)[0],'Wasser sichtbar')
        moved=[.01,.01,.15,.15]
        self.assertEqual(sheep_water.assess(self.db,self.directory,self.image('blue'),[],moved)[0],'Unklar')
