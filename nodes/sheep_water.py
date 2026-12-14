"""Conservative comparison of the trough interior against two verified camera views."""
import io
import json
import sqlite3

import numpy as np
from PIL import Image


def crops(data, roi):
    with Image.open(io.BytesIO(data)) as original:
        image = original.convert('RGB')
        w, h = image.size
        left, top, right, bottom = [round(v*n) for v,n in zip(roi,(w,h,w,h))]
        if right-left < 24 or bottom-top < 16:
            return None
        # The surrounding ring verifies the same viewpoint and lighting.
        pad_x, pad_y = (right-left)//2, (bottom-top)//2
        outer = image.crop((max(0,left-pad_x),max(0,top-pad_y),min(w,right+pad_x),min(h,bottom+pad_y)))
        inner = image.crop((left,top,right,bottom))
        outer = np.asarray(outer.resize((32,32)),dtype=float)
        ring = np.concatenate((outer[0],outer[-1],outer[:,0],outer[:,-1]))
        return np.asarray(inner.resize((32,24)),dtype=float), ring, w/h


def distance(a,b):
    return float(np.mean(np.abs(a-b)))


def nearby(roi,detections):
    if detections is None or roi is None:
        return None
    left,top,right,bottom=roi
    count=0
    for _,encoded in detections:
        x,y,r,b=json.loads(encoded)
        if min(r,right)>max(x,left) and min(b,bottom)>max(y,top):
            count+=1
    return count


def assess(db, directory, data, detections, position=None):
    refs = db.execute('SELECT id,frame,level,roi FROM stall_water_reference ORDER BY id DESC LIMIT 1').fetchone()
    roi=json.loads(refs[3]) if refs else None
    near=nearby(position or roi,detections)
    if not refs:
        return 'Unklar','Bestätigte Referenz für den Wasserstand fehlt.',near,None,None
    if position and not (position[0]<=roi[0]<roi[2]<=position[2] and position[1]<=roi[1]<roi[3]<=position[3]):
        return 'Unklar','Wasserreferenz liegt außerhalb der gespeicherten Tränkerposition.',near,None,None
    if detections is None:
        return 'Unklar','Bildqualität oder Tiererkennung unzureichend.',None,None,None
    if near:
        return 'Unklar','Schaf-Erkennung überlappt den Tränker. Wasseroberfläche möglicherweise verdeckt.',near,None,None
    # A new region invalidates earlier calibration, even if a previous region is later reused.
    floor=db.execute('SELECT coalesce(max(id),0) FROM stall_water_reference WHERE roi<>?',(refs[3],)).fetchone()[0]
    rows=db.execute("""SELECT r.level,r.id,a.digest FROM stall_water_reference r JOIN stall_attempt a ON a.id=r.frame
        WHERE r.id IN (SELECT max(id) FROM stall_water_reference WHERE id>? GROUP BY level)""",(floor,)).fetchall()
    if len(rows)!=2:
        return 'Unklar','Zwei bestätigte Referenzen am selben Bildausschnitt fehlen.',near,None,None
    images={}
    current=crops(data,roi)
    with sqlite3.connect(directory/'stallbilder.sqlite') as blobs:
        for level,index,digest in rows:
            row=blobs.execute('SELECT jpeg FROM image WHERE digest=?',(digest,)).fetchone()
            if row:
                images[level]=(index,crops(row[0],roi))
    if not current or len(images)!=2 or not all(item[1] for item in images.values()):
        return 'Unklar','Bildauflösung oder Referenzbild unzureichend.',near,None,None
    low_id,low=images['Niedrig oder leer']
    wet_id,wet=images['Wasser sichtbar']
    separation=distance(low[0],wet[0])
    scores=sorted((distance(current[0],view[0]),level,view) for level,(_,view) in images.items())
    best,level,view=scores[0]
    if (abs(current[2]/view[2]-1)>.02 or separation<22 or best>14 or best>separation*.35
            or scores[1][0]-best<16 or distance(current[1],view[1])>14):
        return 'Unklar','Licht, Blickwinkel oder Wasserfläche nicht eindeutig vergleichbar.',near,low_id,wet_id
    return level,'Bildvergleich mit bestätigten Tränkerreferenzen.',near,low_id,wet_id


def record(db,directory,frame,data,observed,detections):
    try:
        learning=db.execute("SELECT EXISTS(SELECT 1 FROM stall_training WHERE julianday('now')<julianday(started)+7)").fetchone()[0]
        point=db.execute('SELECT width,height,roi FROM stall_trough_position WHERE id=1').fetchone()
        position=json.loads(point[2]) if point else None
        same_view=True
        if point:
            with Image.open(io.BytesIO(data)) as picture:
                same_view=picture.width*point[1]==picture.height*point[0]
        if not same_view:
            result=('Unklar','Seitenverhältnis der Stallansicht abweichend.',None,None,None)
        elif learning:
            result=('Unklar','Einlernzeit läuft.',nearby(position,detections),None,None)
        else:
            result=assess(db,directory,data,detections,position)
    except (ValueError,TypeError,OSError,KeyError):
        result=('Unklar','Tränkerreferenz nicht lesbar.',None,None,None)
    db.execute('INSERT OR IGNORE INTO stall_water_result(frame,observed,level,reason,near_count,low_ref,wet_ref) VALUES(?,?,?,?,?,?,?)',
               (frame,observed,*result))
