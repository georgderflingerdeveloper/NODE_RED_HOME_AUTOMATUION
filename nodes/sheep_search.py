"""Look for overlooked animals in pairs of archived Stall video frames."""
import datetime as dt
import hashlib
import json
import time

# Keep one slot for recent footage and one for the most recent field count.
PERIOD = 300
# Overlapping views of the dark left side, the feed rack and the foreground.
REGIONS = ((0, .04, .40, .62), (.24, .01, .77, .57), (0, .34, .68, 1))


def extra_views(jpeg, detect):
    import cv2
    import numpy as np
    image = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError('Stallbild nicht lesbar.')
    cv2.setNumThreads(2)
    height, width = image.shape[:2]
    gamma = np.round(255*(np.arange(256)/255)**.60).astype(np.uint8)
    views = [[], []]
    for x1, y1, x2, y2 in REGIONS:
        left, right = round(x1*width), round(x2*width)
        top, bottom = round(y1*height), round(y2*height)
        tile = image[top:bottom, left:right]
        # Compare different exposure and orientation. Overlapping tiles from
        # the same pass never give a second vote.
        for mirror, part in enumerate((cv2.LUT(tile, gamma), cv2.flip(tile, 1))):
            for score, (x, y, u, v) in detect(part, threshold=.30, swap=False, top_class=True):
                if mirror:
                    x, u = 1-u, 1-x
                if x < .015 or y < .015 or u > .985 or v > .985:
                    continue
                box = [(left+x*(right-left))/width, (top+y*(bottom-top))/height,
                       (left+u*(right-left))/width, (top+v*(bottom-top))/height]
                views[mirror].append([round(score, 4), [round(n, 5) for n in box]])
    return views


def frame_pairs(ledger, start, stop, now):
    # Both images must belong to one clip. Single snapshots cannot supply
    # the independent observation needed to count another body.
    rows = ledger.execute("""SELECT a.digest, a.width, s.clip, s.offset_ms, a.detected,
                checked, v.views IS NOT NULL
            FROM stall_attempt a INDEXED BY stall_count_time
            JOIN stall_clip_sample s ON s.frame=a.id
            JOIN stored.views_v1 regular ON regular.digest=a.digest
            LEFT JOIN stored.search_views v ON v.digest=a.digest
            WHERE a.source IN ('Reolink','Videobild') AND a.digest IS NOT NULL AND a.detected IS NOT NULL
              AND coalesce(a.observed,a.received)>=? AND coalesce(a.observed,a.received)<?
            ORDER BY coalesce(a.observed,a.received) DESC, a.id DESC""", (start, stop))
    clips = {}
    pairs = []
    for digest, width, clip, offset, detected, checked, ready in rows:
        if checked and not ready and now-checked < 3600:
            continue
        others = clips.setdefault(clip, [])
        for other, position, hits, done in others:
            if other == digest or not 900 <= abs(position-offset) <= 5000 or ready and done:
                continue
            pending = [key for key, complete in ((digest, ready), (other, done)) if not complete]
            pairs.append(((width or 0) >= 1920, detected+hits, pending))
        others.append((digest, offset, detected, ready))
    return pairs


def select_frames(ledger, search, now):
    def stamp(seconds):
        return dt.datetime.fromtimestamp(seconds, dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')

    current = search['recent']
    control = search.get('control')
    selected = []
    if control and control['target'] and control['gap'] != 0:
        pairs = frame_pairs(ledger, control['from'], control['to'], now)
        if pairs:
            selected.extend(max(pairs, key=lambda p: p[:2])[2])
    if current['target'] and not current.get('repeated'):
        # If the camera is offline, work through remaining recordings from the
        # past day. Latest footage has priority over the backlog.
        for start, stop in ((now-3600, now), (now-86400, now-3600)):
            if len(selected) >= 4:
                break
            pairs = frame_pairs(ledger, stamp(start), stamp(stop), now)
            for _, _, pending in sorted(pairs, key=lambda p: p[0], reverse=True):
                new = [key for key in pending if key not in selected]
                if len(selected)+len(new) <= 4:
                    selected.extend(new)
                if len(selected) >= 4:
                    break
    return selected


def search(ledger, archive, cache, detect, now=None):
    """Run at most once per five minutes in the existing low-priority worker."""
    now = int(time.time() if now is None else now)
    if not cache.execute("SELECT 1 FROM sqlite_master WHERE name='search_run'").fetchone():
        return
    previous = cache.execute('SELECT checked FROM search_run WHERE id=1').fetchone()
    # Compare minute slots so a little scheduler jitter does not stretch
    # every second five-minute interval to six minutes.
    if previous and 0 <= now//60-previous[0]//60 < PERIOD//60:
        return
    row = cache.execute('SELECT result FROM count_status WHERE id=1').fetchone()
    request = row and json.loads(row[0]).get('search')
    if not request:
        return
    import cv2
    frames = select_frames(ledger, request, now)
    results = []
    for digest in frames:
        found = archive.execute('SELECT jpeg FROM image WHERE digest=?', (digest,)).fetchone()
        views = None
        if found and hashlib.sha256(found[0]).hexdigest() == digest:
            try:
                views = json.dumps(extra_views(found[0], detect), separators=(',', ':'))
            except (ValueError, cv2.error):
                pass
        results.append((digest, now, views))
    with cache:
        cache.executemany('INSERT OR REPLACE INTO search_views VALUES(?,?,?)', results)
        cache.executemany('DELETE FROM counts_v1 WHERE digest=?',
                          [(digest,) for digest, _, views in results if views])
        scanned = sum(views is not None for _, _, views in results)
        cache.execute('INSERT OR REPLACE INTO search_run VALUES(1,?,?,?,?)',
                      (now, now+PERIOD, scanned, len(results)-scanned))
