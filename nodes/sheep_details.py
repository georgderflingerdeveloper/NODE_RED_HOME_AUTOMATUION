"""Extra evidence from the fixed HD camera. All output can be rebuilt from JPEGs."""
from functools import lru_cache
import hashlib
import json

import cv2
import numpy as np


def ear_marks(image):
    # Local colour contrast keeps the yellow tags visible even through the blue haze.
    blue, green, red = cv2.split(image.astype('int16'))
    yellow = (np.minimum(green, red)-blue).astype('float32')
    contrast = yellow-cv2.blur(yellow, (41, 41))
    mask = ((contrast > 18) & (red > 95) & (green > 85) & (abs(red-green) < 45)).astype('uint8')
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    _, _, stats, points = cv2.connectedComponentsWithStats(mask)
    return [(int(a), int(b)) for (x,y,w,h,n),(a,b) in zip(stats,points)
            if 12 <= n <= 300 and .4 < w/h < 2.5 and n > .38*w*h
            and contrast[y:y+h, x:x+w].max() > 28]


@lru_cache(maxsize=1)
def horn_paths():
    # Normalized face with 80 px between ears. Sample tapering rays on each side.
    y,x,angle = np.mgrid[52:77:4, 10:31:5, -10:71:5].reshape(3,-1,1)
    phi = np.radians(angle)
    length = np.arange(0,39,2)
    radius = np.linspace(10,6,len(length))
    return [((x+length*np.cos(phi)+offset*np.sin(phi)).astype('f'),
             (y-length*np.sin(phi)+offset*np.cos(phi)).astype('f'))
            for offset in (0,-radius,radius)]


def horn_score(side):
    middle,left,right = [cv2.remap(side,x,y,cv2.INTER_LINEAR) for x,y in horn_paths()]
    contrast = middle-np.maximum(left,right)
    return float(np.mean(np.clip(contrast,-10,25),axis=1).max())


def horn_pairs(image):
    image = cv2.resize(image,(1920,1080),interpolation=cv2.INTER_AREA)
    marks = ear_marks(image)
    if not 2 <= len(marks) <= 100:
        return []
    gray = cv2.cvtColor(image,cv2.COLOR_BGR2GRAY)
    pairs = []
    for a in marks:
        for b in marks:
            dx,dy = b[0]-a[0], b[1]-a[1]
            span = (dx*dx+dy*dy)**.5
            if not (35 < span < 100 and abs(dy) < .85*dx):
                continue
            cx,cy = (a[0]+b[0])/2,(a[1]+b[1])/2
            transform = np.float32([[dx,-dy,cx*80-100*dx+100*dy],
                                    [dy,dx,cy*80-100*dy-100*dx]])/80
            face = cv2.warpAffine(gray,transform,(200,135),flags=cv2.WARP_INVERSE_MAP|cv2.INTER_LINEAR)
            face = cv2.GaussianBlur(face,(5,5),1.3).astype('float32')
            score = min(horn_score(face[:,99::-1]),horn_score(face[:,100:]))
            if score >= 11:
                pairs.append((score,a,b,cx,cy,span))
    used, heads = set(),[]
    for _,a,b,x,y,s in sorted(pairs,reverse=True):
        if a in used or b in used:
            continue
        used.update((a,b))
        heads.append([round(max(0,min(1,v/n)),5) for v,n in
                      zip((x-s,y-1.35*s,x+s,y+.48*s),(1920,1080)*2)])
    return heads


def sharpness(image):
    gray = cv2.cvtColor(image,cv2.COLOR_BGR2GRAY)
    edges = cv2.convertScaleAbs(cv2.Laplacian(cv2.GaussianBlur(gray,(3,3),0),cv2.CV_16S,ksize=3))
    edges[(gray < 15) | (gray > 240)] = 0
    return cv2.resize(edges,(32,18),interpolation=cv2.INTER_AREA).tolist()


def sample_area(image, box):
    h,w = image.shape[:2]
    x,y,r,b = [round(v*n) for v,n in zip(box,(w,h,w,h))]
    if r-x < 24 or b-y < 16:
        return None
    patch = image[y:b,x:r]
    # Compare colour and the fine structure of hay, bars and reflections by tile.
    gray = cv2.cvtColor(patch,cv2.COLOR_BGR2GRAY)
    texture = cv2.absdiff(gray,cv2.blur(gray,(7,7)))
    pixels = np.dstack((patch,cv2.convertScaleAbs(texture,alpha=4)))
    return cv2.resize(pixels,(16,12),interpolation=cv2.INTER_AREA).ravel().tolist()


def rack_structure(patch):
    """Separate the parallel bars of the rack from straw crossing its upper edge."""
    gray = cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY)
    smooth = cv2.GaussianBlur(gray, (5, 5), 1.2)
    dx = cv2.Sobel(smooth, cv2.CV_32F, 1, 0)
    dy = cv2.Sobel(smooth, cv2.CV_32F, 0, 1)
    strength, angle = cv2.cartToPolar(dx, dy, angleInDegrees=True)
    along_bars = (angle % 180 > 15) & (angle % 180 < 45)
    top = strength[:len(strength)//2]
    return dict(edges=round(float(np.mean(top > 15)), 4),
                strong=round(float(np.mean(strength > 45)), 4),
                bars=round(float(strength[along_bars].sum()/max(strength.sum(), 1)), 4))


def level_crop(image, box, feed):
    h,w = image.shape[:2]
    x,y,r,b = [round(v*n) for v,n in zip(box,(w,h,w,h))]
    patch = image[y:b,x:r]
    if r-x < 24 or b-y < 16:
        return None, None
    # Some partial hub downloads decode into green or white blocks inside an
    # otherwise usable frame. Test the two regions independently.
    blue,green,red = cv2.split(patch[::3,::3])
    missing = ((green > 95) & (blue < 35) & (red < 35)) | ((green > 248) & (red > 248) & (blue > 248))
    if np.mean(missing) > .05 or green.std() < 3:
        return None, None
    shape = rack_structure(patch) if feed else None
    scale = min(1, 480/(r-x), 196/(b-y))
    if scale < 1:
        patch = cv2.resize(patch, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    ok,jpeg = cv2.imencode('.jpg', patch, [cv2.IMWRITE_JPEG_QUALITY, 87])
    return (jpeg.tobytes(), shape) if ok else (None, None)


def update_details(db, archive, cache, limit):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='stall_hd_area'").fetchone():
        return
    cv2.setNumThreads(2)
    areas = db.execute('SELECT kind,roi,width,height FROM stall_hd_area ORDER BY kind').fetchall()
    key = json.dumps(areas,separators=(',',':'))
    cache.execute("""CREATE TABLE IF NOT EXISTS level_crops_v1(
        digest TEXT PRIMARY KEY, areas TEXT NOT NULL, structure TEXT, feed BLOB, water BLOB)""")
    rows = db.execute("""SELECT a.digest, d.digest IS NULL OR d.areas<>? AS needs_details
        FROM stall_attempt a LEFT JOIN stored.details_v1 d USING(digest)
        LEFT JOIN stored.level_crops_v1 c USING(digest)
        WHERE a.source IN ('Reolink','Videobild') AND a.width>=1920 AND a.height>=1080
        AND a.detected IS NOT NULL AND a.digest IS NOT NULL
        AND (needs_details OR c.digest IS NULL OR c.areas<>?)
        ORDER BY needs_details DESC, coalesce(a.observed,a.received) DESC LIMIT ?""",
                      (key,key,limit or -1)).fetchall()
    for digest, needs_details in rows:
        row = archive.execute('SELECT jpeg FROM image WHERE digest=?',(digest,)).fetchone()
        if not row or hashlib.sha256(row[0]).hexdigest()!=digest:
            continue
        image = cv2.imdecode(np.frombuffer(row[0],np.uint8),cv2.IMREAD_COLOR)
        if image is None:
            continue
        h,w = image.shape[:2]
        boxes = {kind:json.loads(roi) for kind,roi,rw,rh in areas if w*rh==h*rw}
        crops = {kind:level_crop(image, box, kind=='Futterkrippe') for kind,box in boxes.items()}
        feed,structure = crops.get('Futterkrippe', (None,None))
        water,_ = crops.get('Tränker', (None,None))
        # Reuse the same decode for new photos. Backfilling small previews does
        # not repeat horn detection or affect the occupancy estimate.
        with cache:
            if needs_details:
                samples = {kind:sample_area(image, box) for kind,box in boxes.items()}
                cache.execute('INSERT OR REPLACE INTO details_v1 VALUES(?,?,?,?,?)',
                              (digest,json.dumps(horn_pairs(image)),json.dumps(sharpness(image)),key,
                               json.dumps(samples,separators=(',',':'))))
            cache.execute('INSERT OR REPLACE INTO level_crops_v1 VALUES(?,?,?,?,?)',
                          (digest,key,json.dumps(structure),feed,water))
