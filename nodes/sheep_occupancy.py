"""Rebuildable local sheep detections for estimating simultaneous occupancy."""
from contextlib import closing
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import time


@lru_cache(maxsize=1)
def network():
    import cv2
    cv2.setNumThreads(2)
    return cv2.dnn.readNetFromONNX(str(Path.home()/'.local/share/georg-stallkamera/yolox-s.onnx'))


def detect_view(image, *, threshold, swap, top_class):
    import cv2
    import numpy as np
    height, width = image.shape[:2]
    ratio = min(640 / width, 640 / height)
    resized = cv2.resize(image, (max(1, int(width*ratio)), max(1, int(height*ratio))))
    canvas = np.full((640, 640, 3), 114, dtype=np.uint8)
    canvas[:resized.shape[0], :resized.shape[1]] = resized
    net = network()
    net.setInput(cv2.dnn.blobFromImage(canvas, swapRB=swap))
    output = net.forward()[0]
    # YOLOX predicts cell offsets at three strides. Sheep has index 18 in COCO.
    offsets, scores, start = [], [], 0
    for stride in (8, 16, 32):
        side = 640 // stride
        rows = output[start:start+side*side]
        start += side*side
        confidence = rows[:, 4] * rows[:, 5+18]
        selected = confidence >= threshold
        if top_class:
            selected &= rows[:, 5:].argmax(axis=1) == 18
        for index in np.flatnonzero(selected):
            x, y, w, h = rows[index, :4]
            cx, cy = (x + index % side)*stride, (y + index // side)*stride
            w, h = np.exp([w, h])*stride
            offsets.append([float(cx-w/2), float(cy-h/2), float(w), float(h)])
            scores.append(float(confidence[index]))
    boxes = []
    for index in cv2.dnn.NMSBoxes(offsets, scores, threshold, 0.50):
        x, y, w, h = offsets[index]
        box = [min(1.0, max(0.0, v / (size*ratio))) for v, size in
               zip((x, y, x+w, y+h), (width, height, width, height))]
        if box[0] < box[2] and box[1] < box[3]:
            boxes.append((scores[index], box))
    return boxes


def detail_views(image):
    """Map two passes over overlapping tiles back to full-frame coordinates."""
    import cv2
    height, width = image.shape[:2]
    tile_w, tile_h = round(width*.48), round(height*.68)
    views = [[], []]
    for top in (0, height-tile_h):
        for left in (0, (width-tile_w)//2, width-tile_w):
            tile = image[top:top+tile_h, left:left+tile_w]
            for flip, part in enumerate((tile, cv2.flip(tile, 1))):
                hits = detect_view(part, threshold=.24, swap=False, top_class=True)
                for score, (x, y, right, bottom) in hits:
                    if flip:
                        x, right = 1-right, 1-x
                    # Discard fragments on interior edges, retain actual image borders.
                    if ((left and x < .025) or (left+tile_w < width and right > .975)
                            or (top and y < .025) or (top+tile_h < height and bottom > .975)):
                        continue
                    box = [(left+x*tile_w)/width, (top+y*tile_h)/height,
                           (left+right*tile_w)/width, (top+bottom*tile_h)/height]
                    # Overlaps from adjacent tiles must not provide additional votes.
                    views[flip].append([round(score, 4), [round(n, 5) for n in box]])
    return views


def shadow_views(image):
    """Two high-contrast looks at the shaded side of the fixed stall camera."""
    import cv2
    gray = cv2.cvtColor(cv2.resize(image, (1920, 1080), interpolation=cv2.INTER_AREA),
                        cv2.COLOR_BGR2GRAY)
    light = cv2.createCLAHE(clipLimit=5, tileGridSize=(16, 9)).apply(gray)
    top, bottom, right = int(.17*1080), int(.72*1080), int(.48*1920)
    tile = cv2.cvtColor(light[top:bottom, :right], cv2.COLOR_GRAY2BGR)
    views = []
    for mirror, part in enumerate((tile, cv2.flip(tile, 1))):
        hits = []
        for score, (x, y, u, v) in detect_view(part, threshold=.20, swap=False, top_class=True):
            if mirror:
                x, u = 1-u, 1-x
            if y < .025 or u > .975 or v > .975:
                continue
            box = [x*right/1920, (top+y*(bottom-top))/1080,
                   u*right/1920, (top+v*(bottom-top))/1080]
            hits.append([round(score, 4), [round(n, 5) for n in box]])
        views.append(hits)
    return views


def count_views(data):
    import cv2
    import numpy as np
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError('Stallbild nicht lesbar.')
    cv2.setNumThreads(2)
    lab = cv2.cvtColor(image, cv2.COLOR_BGR2LAB)
    lab[:, :, 0] = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(8, 8)).apply(lab[:, :, 0])
    light = cv2.cvtColor(lab, cv2.COLOR_LAB2BGR)
    width = image.shape[1]
    crop = round(width*.635)
    views = []
    for part, offset, mirror in [(light, 0, False), (cv2.flip(light, 1), 0, True),
                                 (light[:, :crop], 0, False), (light[:, -crop:], width-crop, False)]:
        boxes = []
        for score, (x, y, right, bottom) in detect_view(part, threshold=.12, swap=False, top_class=False):
            if mirror:
                x, right = 1-right, 1-x
            # A sheep cut in half at the crop boundary must not become two additional animals.
            span = part.shape[1]
            if (offset and x < .015) or (offset+span < width and right > .985):
                continue
            box = [(x*span+offset)/width, y, (right*span+offset)/width, bottom]
            boxes.append([round(score, 4), [round(n, 5) for n in box]])
        views.append(boxes)
    if width >= 1920 and image.shape[0] >= 1080:
        views.extend(detail_views(light))
        views.extend(shadow_views(image))
    return views


def upgrade_hd(cache, archive, limit):
    """Reuse the original six model passes when upgrading a cached HD frame."""
    if cache.execute('PRAGMA user_version').fetchone()[0] >= 2:
        return
    rows = cache.execute("""SELECT digest, views FROM details_v1 JOIN views_v1 USING(digest)
        WHERE json_array_length(views)=6 LIMIT ?""", (limit,)).fetchall()
    if not rows:
        # New HD frames already include both shadow passes. Once migrated,
        # avoid scanning all saved model results on every minute tick.
        if cache.execute('PRAGMA user_version').fetchone()[0] == 1:
            cache.execute('PRAGMA user_version=2')
        return
    import cv2
    import numpy as np
    cv2.setNumThreads(2)
    for digest, encoded in rows:
        row = archive.execute('SELECT jpeg FROM image WHERE digest=?', (digest,)).fetchone()
        if not row or hashlib.sha256(row[0]).hexdigest() != digest:
            continue
        image = cv2.imdecode(np.frombuffer(row[0], np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            continue
        views = json.loads(encoded) + shadow_views(image)
        with cache:
            cache.execute('UPDATE views_v1 SET views=? WHERE digest=?',
                          (json.dumps(views, separators=(',', ':')), digest))
            cache.execute('DELETE FROM counts_v1 WHERE digest=?', (digest,))


def update(directory, limit=12):
    started = time.monotonic()

    def read_only(name):
        return closing(sqlite3.connect((directory/name).as_uri()+'?mode=ro', uri=True, timeout=8))

    with closing(sqlite3.connect(directory/'zaehlung.sqlite', timeout=8)) as cache, \
            read_only('herdenbuch.sqlite') as ledger, read_only('stallbilder.sqlite') as archive:
        cache.execute('PRAGMA journal_mode=WAL')
        cache.execute('CREATE TABLE IF NOT EXISTS views_v1(digest TEXT PRIMARY KEY, views TEXT NOT NULL)')
        cache.execute('CREATE TABLE IF NOT EXISTS details_v1(digest TEXT PRIMARY KEY,heads TEXT,sharpness TEXT,areas TEXT,samples TEXT)')
        # Release the ledger read lock before CPU-intensive image analysis.
        ledger.execute('ATTACH DATABASE ? AS stored', ((directory/'zaehlung.sqlite').as_uri()+'?mode=ro',))
        records = ledger.execute("""SELECT digest FROM stall_attempt a
            WHERE source IN ('Reolink','Videobild') AND digest IS NOT NULL AND detected IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM stored.views_v1 WHERE digest=a.digest)
            ORDER BY coalesce(observed,received) DESC,id DESC LIMIT ?""", (limit or -1,)).fetchall()
        for digest, in records:
            if cache.execute('SELECT 1 FROM views_v1 WHERE digest=?', (digest,)).fetchone():
                continue
            row = archive.execute('SELECT jpeg FROM image WHERE digest=?', (digest,)).fetchone()
            if not row or hashlib.sha256(row[0]).hexdigest() != digest:
                continue
            views = count_views(row[0])
            with cache:
                cache.execute('INSERT OR IGNORE INTO views_v1 VALUES(?,?)',
                              (digest, json.dumps(views, separators=(',', ':'))))
        from sheep_details import update_details
        update_details(ledger,archive,cache,limit)
        if cache.execute("SELECT 1 FROM sqlite_master WHERE name='counts_v1'").fetchone():
            upgrade_hd(cache, archive, 8 if limit else -1)
            # Leave headroom for the normal count within the minute service.
            if limit and time.monotonic()-started < 45:
                from sheep_search import search
                try:
                    search(ledger, archive, cache, detect_view)
                except (sqlite3.Error, ValueError, RuntimeError) as error:
                    # Missing a search slot must not cancel the regular minute count.
                    print('Nachsuche ausgesetzt:', type(error).__name__, file=sys.stderr)


if __name__ == '__main__':
    os.umask(0o077)
    update(Path(sys.argv[1]).resolve(), limit=12 if '--batch' in sys.argv else None)
