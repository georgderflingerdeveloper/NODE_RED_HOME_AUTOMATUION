"""One bounded Reolink snapshot and local sheep detection, started by Node-RED."""
from contextlib import contextmanager, nullcontext
import datetime as dt
import hashlib
import io
import ipaddress
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys
from urllib.parse import urlsplit

from urllib3.exceptions import HTTPError as StreamError
import requests
from PIL import Image, ImageStat
import sheep_video
from sheep_occupancy import detect_view
import sheep_water
import sheep_remote
import sheep_snapshot_queue
from sheep_wifi import CameraWifiAdapter, WifiError, visit, stall_visible
from subprocess import TimeoutExpired

MODEL = 'YOLOX-S COCO 2022nov / sheep / 0.35'
LIMIT = 8 * 1024 * 1024


class CaptureError(Exception):
    pass


def timestamp():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


@contextmanager
def camera_session(config):
    origin = urlsplit(config['origin'])
    ip = ipaddress.ip_address(origin.hostname or '')
    if origin.scheme not in ('http', 'https') or not ip.is_private or ip.is_loopback or ip.is_link_local or origin.username or origin.password or origin.path.strip('/') or origin.query or origin.fragment:
        raise CaptureError('Lokale Kameraadresse im Herdenbuch-Knoten prüfen.')
    channel = int(config['channel'])
    if not 0 <= channel < 256:
        raise CaptureError('Kamerakanal prüfen.')
    url = f'{origin.scheme}://{origin.netloc}/cgi-bin/api.cgi'
    with requests.Session() as session:
        session.trust_env = False
        if config.get('switchWifi'):
            session.mount(origin.scheme+'://', CameraWifiAdapter())
        session.verify = config.get('ca') or True
        login = [{'cmd': 'Login', 'action': 0, 'param': {'User': {
            'userName': config['user'], 'password': config['password']}}}]
        response = session.post(url, params={'cmd': 'Login', 'token':'null'}, json=login, timeout=(20, 45), allow_redirects=False)
        if response.status_code != 200:
            raise CaptureError(f'Kamera-Anmeldung meldet HTTP {response.status_code}.')
        try:
            token = response.json()[0]['value']['Token']['name']
        except (ValueError, KeyError, TypeError, IndexError):
            raise CaptureError('Kamera-Anmeldung abgewiesen. Gerätezugang und CGI prüfen.') from None
        try:
            yield session, url, token, channel
        finally:
            try:
                session.post(url, params={'cmd': 'Logout', 'token': token}, json=[{'cmd': 'Logout', 'param': {}}],
                             timeout=(2, 2), allow_redirects=False)
            except requests.RequestException:
                pass


def snapshot(session,url,token,channel):
    params = {'cmd': 'Snap', 'channel': channel, 'snapType': 'sub', 'rs': secrets.token_hex(8), 'token': token}
    with session.get(url, params=params, timeout=(20, 60), stream=True, allow_redirects=False) as image:
        if image.status_code != 200:
            raise CaptureError(f'Bildabruf meldet HTTP {image.status_code}.')
        result = bytearray()
        for chunk in image.iter_content(65536):
            result.extend(chunk)
            if len(result) > LIMIT:
                raise CaptureError('Bild überschreitet 8 MiB.')
        return bytes(result)


def detect(data):
    import cv2
    import numpy as np
    cv2.setNumThreads(2)
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    return [(score, json.dumps(box)) for score, box in
            detect_view(image, threshold=.35, swap=True, top_class=True)]


def features(gray, box):
    import cv2
    height, width = gray.shape
    x, y, right, bottom = [round(v*n) for v, n in zip(box, (width, height, width, height))]
    crop = gray[y:bottom, x:right]
    if min(crop.shape, default=0) < 16:
        return None
    scale = min(1.0, 480 / max(crop.shape))
    if scale < 1:
        crop = cv2.resize(crop, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    pts, descriptors = cv2.SIFT_create(nfeatures=320).detectAndCompute(crop, None)
    if descriptors is None or len(pts) < 8:
        return None
    return pts, descriptors


def agreement(reference, candidate):
    import cv2
    import numpy as np
    pairs = cv2.BFMatcher().knnMatch(reference[1], candidate[1], k=2)
    good = [m for m, n in pairs if m.distance < 0.70 * n.distance]
    if len(good) < 8 or len({m.trainIdx for m in good}) < 8:
        return 0
    src = np.float32([reference[0][m.queryIdx].pt for m in good])
    dst = np.float32([candidate[0][m.trainIdx].pt for m in good])
    _, mask = cv2.estimateAffinePartial2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=3)
    if mask is None:
        return 0
    count = int(mask.sum())
    return count if count >= 8 and count >= 0.65 * len(good) else 0


def individual_notes(detections,width,height):
    boxes=[json.loads(encoded) for _,encoded in detections]
    notes=[]
    for i,((score,_),(l,t,r,b)) in enumerate(zip(detections,boxes)):
        area=(r-l)*(b-t)
        note='Einzelausschnitt'
        for j,(x,y,right,bottom) in enumerate(boxes):
            intersection=max(0,min(r,right)-max(l,x))*max(0,min(b,bottom)-max(t,y))
            if i!=j and intersection>.12*min(area,(right-x)*(bottom-y)):
                note='Überlagerung mit anderem Tier'
                break
        if note=='Einzelausschnitt' and (score<.6 or min((r-l)*width,(b-t)*height)<40 or area>.60):
            note='Einzeltier nicht sicher abgrenzbar'
        notes.append(note)
    return notes


def crop_appearances(data, boxes):
    if not boxes:
        return []
    descriptions = []
    with Image.open(io.BytesIO(data)) as image:
        gray = image.convert('L')
        for encoded in boxes:
            left, top, right, bottom = json.loads(encoded)
            cx, cy = (left + right) / 2, (top + bottom) / 2
            # The centre reduces background influence. Brightness describes this exposure only.
            w, h = gray.size
            x, y = min(w-1, int((left+cx)*w/2)), min(h-1, int((top+cy)*h/2))
            patch = gray.crop((x, y, max(x+1, round((right+cx)*w/2)), max(y+1, round((bottom+cy)*h/2))))
            median = ImageStat.Stat(patch).median[0]
            brightness = 'hell' if median >= 160 else 'dunkel' if median < 85 else 'mittelhell'
            horizontal = 'links' if cx < 1/3 else 'rechts' if cx > 2/3 else 'mittig'
            vertical = 'oben' if cy < 1/3 else 'unten' if cy > 2/3 else 'auf mittlerer Höhe'
            descriptions.append(f'Im Bild {horizontal}, {vertical}. Ausschnittmitte {brightness}.')
    return descriptions


def describe_archived(db, directory, limit=24):
    frames = db.execute("""SELECT DISTINCT frame FROM stall_detection WHERE appearance=''
        ORDER BY frame DESC LIMIT ?""", (limit,)).fetchall()
    if not frames:
        return 0
    updates = []
    with sqlite3.connect((directory / 'stallbilder.sqlite').as_uri()+'?mode=ro', uri=True) as images:
        for (frame,) in frames:
            digest, = db.execute('SELECT digest FROM stall_attempt WHERE id=?', (frame,)).fetchone()
            original = images.execute('SELECT jpeg FROM image WHERE digest=?', (digest,)).fetchone()
            if original:
                rows = db.execute("SELECT slot,box FROM stall_detection WHERE frame=? AND appearance=''", (frame,)).fetchall()
                descriptions = crop_appearances(original[0], [box for _, box in rows])
                updates.extend((value, frame, slot) for (slot, _), value in zip(rows, descriptions))
    if updates:
        with db:
            db.executemany("UPDATE stall_detection SET appearance=? WHERE frame=? AND slot=? AND appearance=''", updates)
            db.execute('UPDATE stall_version SET revision=revision+1')
    return len(updates)


def update_old_individuals(db):
    frames=db.execute("""SELECT DISTINCT a.id,a.width,a.height FROM stall_detection d JOIN stall_attempt a ON a.id=d.frame
        WHERE d.identity_note='Einzelprüfung ausstehend' AND a.width>0 AND a.height>0 ORDER BY a.id DESC LIMIT 100""").fetchall()
    for frame,width,height in frames:
        found=db.execute('SELECT slot,score,box FROM stall_detection WHERE frame=? ORDER BY slot',(frame,)).fetchall()
        notes=individual_notes([(score,box) for _,score,box in found],width,height)
        # Suggestions made before the individual check are withdrawn; human observations stay intact.
        db.executemany("UPDATE stall_detection SET identity_note=?,reference=NULL,matches=NULL WHERE frame=? AND slot=? AND identity_note='Einzelprüfung ausstehend'",
                       [(note,frame,slot) for (slot,_,_),note in zip(found,notes)])
    if frames:
        db.execute('UPDATE stall_version SET revision=revision+1')
        db.commit()


def compare_horns(db, directory, data, detections, notes):
    import cv2
    import numpy as np
    if 'Einzelausschnitt' not in notes:
        return {}
    # Use up to three recent viewpoints for each active animal.
    refs=db.execute("""SELECT id,animal,roi,digest FROM (
        SELECT r.id,r.animal,r.roi,a.digest,row_number() OVER(PARTITION BY r.animal
        ORDER BY (p.review IS NOT NULL) DESC,r.id DESC) AS position
        FROM stall_review r JOIN stall_attempt a ON a.id=r.frame
        JOIN stall_animal registered ON registered.id=r.animal AND registered.deleted_at IS NULL
        LEFT JOIN stall_identity_photo p ON p.review=r.id
        LEFT JOIN stall_detection d ON d.frame=r.frame AND d.slot=r.slot
        WHERE r.animal IS NOT NULL AND r.verdict='Schaf' AND r.roi IS NOT NULL
        AND (p.review IS NOT NULL OR d.identity_note='Einzelausschnitt')
        AND r.id=(SELECT max(id) FROM stall_review WHERE frame=r.frame AND slot=r.slot)
        ) WHERE position<=3""").fetchall()
    if not refs:
        return {}
    templates = []
    with sqlite3.connect(directory / 'stallbilder.sqlite') as images:
        for review, animal, region, digest in refs:
            row = images.execute('SELECT jpeg FROM image WHERE digest=?', (digest,)).fetchone()
            if row:
                photo = cv2.imdecode(np.frombuffer(row[0], np.uint8), cv2.IMREAD_GRAYSCALE)
                descriptor = features(photo, json.loads(region)) if photo is not None else None
                if descriptor:
                    templates.append((review, animal, descriptor))
    gray = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_GRAYSCALE)
    result = {}
    for slot, (_, box) in enumerate(detections, 1):
        if notes[slot-1]!='Einzelausschnitt':
            continue
        candidate = features(gray, json.loads(box))
        if not candidate:
            continue
        scores = {}
        for review, animal, descriptor in templates:
            count = agreement(descriptor, candidate)
            if count > scores.get(animal, (0, None))[0]:
                scores[animal] = (count, review)
        ranked = sorted(scores.values(), reverse=True)
        if ranked and (len(ranked) == 1 or ranked[0][0] >= ranked[1][0] + 4):
            count, review = ranked[0]
            result[slot] = (review, count)
    # Competing boxes that suggest the same animal stay anonymous.
    animals={review:animal for review,animal,_ in templates}
    identities=[animals[review] for review,_ in result.values()]
    return {slot:hit for slot,hit in result.items() if identities.count(animals[hit[0]])==1}


def archive(db, directory, data, received, source="Reolink", observed=None):
    if not data.startswith(b'\xff\xd8\xff') or not data.endswith(b'\xff\xd9') or len(data)>LIMIT:
        raise CaptureError('Kein vollständiges JPEG empfangen.')
    try:
        with Image.open(io.BytesIO(data)) as image:
            width, height = image.size
            if image.format != 'JPEG' or width * height > 32_000_000:
                raise CaptureError('Ungeeignetes Kamerabild.')
            image.load()
            gray=image.convert('L')
            gray.thumbnail((160,160))
            image.thumbnail((240,240))
            preview = image.convert('RGB')
            small = io.BytesIO()
            preview.save(small,format='JPEG',quality=72)
            contrast = ImageStat.Stat(gray).stddev[0]
            usable = min(width,height)>=96 and contrast>=5
    except OSError:
        raise CaptureError('JPEG konnte nicht vollständig gelesen werden.') from None
    digest = hashlib.sha256(data).hexdigest()
    def existing_frame():
        row = db.execute('SELECT id,detected FROM stall_attempt WHERE digest=?', (digest,)).fetchone()
        if row and source in ('Reolink','Videobild') and not db.execute(
                'SELECT 1 FROM stall_water_result WHERE frame=?',(row[0],)).fetchone():
            # A phone export can arrive before the identical frame from the fixed camera.
            hits=None if row[1] is None else db.execute(
                'SELECT score,box FROM stall_detection WHERE frame=?',(row[0],)).fetchall()
            sheep_water.record(db,directory,row[0],data,observed or received,hits)
        if row and source == 'Reolink':
            db.execute("INSERT INTO stall_attempt(received,status,reason) VALUES(?,'Wiederholung','Bytegleiches Bild bereits archiviert.')", (received,))
        return row[0] if row else None

    existing = existing_frame()
    if existing:
        return existing
    # Commit immutable originals first. A retry can reuse an original after interruption.
    with sqlite3.connect(directory / 'stallbilder.sqlite', timeout=8) as images:
        images.execute('CREATE TABLE IF NOT EXISTS image(digest TEXT PRIMARY KEY, jpeg BLOB NOT NULL)')
        images.execute('INSERT OR IGNORE INTO image VALUES(?,?)', (digest, data))
        images.execute('CREATE TABLE IF NOT EXISTS image_preview(digest TEXT PRIMARY KEY, jpeg BLOB NOT NULL)')
        images.execute('INSERT OR IGNORE INTO image_preview VALUES(?,?)',(digest,small.getvalue()))
    detections = None
    status, reason = 'Bild unklar', 'Auflösung oder Bildkontrast zu gering.'
    if usable:
        try:
            detections = detect(data)
            status, reason = 'Ausgewertet', ''
        except Exception:
            status, reason = 'Analyse ausstehend', 'Lokale Bilderkennung prüfen.'
    notes=individual_notes(detections or [],width,height)
    appearances = crop_appearances(data, [box for _, box in detections or []])
    suggestions = {}
    if detections:
        try:
            suggestions = compare_horns(db, directory, data, detections, notes)
        except Exception:
            reason = 'Hornvergleich konnte nicht abgeschlossen werden.'
    db.execute('BEGIN IMMEDIATE')
    existing = existing_frame()
    if existing:
        return existing
    cur = db.execute('INSERT INTO stall_attempt(received,status,reason,digest,width,height,model,detected,source,observed) VALUES(?,?,?,?,?,?,?,?,?,?)',
                     (received, status, reason, digest, width, height, MODEL, len(detections) if detections is not None else None, source, observed))
    db.executemany('INSERT INTO stall_detection(frame,slot,score,box,identity_note,appearance,reference,matches) VALUES(?,?,?,?,?,?,?,?)',
                   [(cur.lastrowid, i, score, box, notes[i-1], appearances[i-1], *suggestions.get(i, (None, None))) for i, (score, box) in enumerate(detections or [], 1)])
    if source in ('Reolink','Videobild'):
        sheep_water.record(db,directory,cur.lastrowid,data,observed or received,detections)
    return cur.lastrowid


def run(directory, config):
    with sqlite3.connect(directory / 'herdenbuch.sqlite', timeout=8) as db:
        db.execute('PRAGMA foreign_keys=ON')
        update_old_individuals(db)
        describe_archived(db, directory)
        if config.get('hubClient'):
            import sheep_hub
            return sheep_hub.collect(db,directory,archive,CaptureError,config.get('pollMinutes', 10))
        def save_pending(jpeg,received):
            try:
                archive(db,directory,jpeg,received)
            except CaptureError as exc:
                db.execute("INSERT INTO stall_attempt(received,status,reason) VALUES(?,'Abruf fehlgeschlagen',?)",
                           (received,str(exc)))

        sheep_snapshot_queue.drain(directory,db,save_pending)
        photo_saved=False
        recording = None
        image_error = video_error = remote_status = None
        check_status,check_detail,checked='Unbestätigt','Keine bestätigte Geräteantwort.',timestamp()
        try:
            if config.get('uid') and config.get('switchWifi') and not stall_visible():
                raise WifiError('WLAN der Stallkamera am Home-PC nicht sichtbar.')
            with visit() if config.get('switchWifi') else nullcontext():
                with camera_session(config) as camera:
                    check_status,check_detail,checked='Online','Direkte Geräteanmeldung erfolgreich.',timestamp()
                    try:
                        data = snapshot(*camera)
                        photo_saved=sheep_snapshot_queue.stage(directory,timestamp(),data)
                        if not photo_saved:
                            raise CaptureError('Einzelbildübertragung unvollständig.')
                    except (CaptureError, requests.RequestException) as exc:
                        image_error = str(exc) if isinstance(exc,CaptureError) else 'Einzelbildabruf unterbrochen.'
                    try:
                        recording = sheep_video.latest_recording(db,*camera)
                    except (sheep_video.VideoError, ValueError, KeyError, TypeError, IndexError, OSError, StreamError, requests.RequestException) as exc:
                        video_error = str(exc) if isinstance(exc,sheep_video.VideoError) else 'Aufnahmeliste oder Videotransfer nicht lesbar.'
        except (CaptureError, WifiError, ValueError, TimeoutExpired, requests.RequestException) as exc:
            reason = str(exc) if isinstance(exc,(CaptureError,WifiError)) else 'Adresse, Kameraverbindung oder TLS-Prüfung prüfen.'
            video_error = video_error or reason
            if not photo_saved:
                image_error = image_error or reason
        sheep_snapshot_queue.drain(directory,db,save_pending)
        if config.get('uid') and (image_error or video_error):
            # A rejected login waits for a new node configuration or a six-hour interval.
            since=max(config.get('configuredAt',''),sheep_video.utc_string(dt.datetime.now(dt.timezone.utc)-dt.timedelta(hours=6)))
            denied=db.execute("SELECT 1 FROM stall_attempt WHERE source='Fernzugriff' AND status=? AND received>=? LIMIT 1",
                              (sheep_remote.DENIED,since)).fetchone()
            if denied:
                remote_status='UID-Zugang wartet nach 401 auf neuen Gerätezugang oder nächsten Wiederholtermin.'
            else:
                remote_status,photo,clip,searched=sheep_remote.retrieve(config,directory,bool(image_error),bool(video_error))
                if remote_status==sheep_remote.OK:
                    check_status,check_detail,checked='Online','Geräteanmeldung über UID erfolgreich.',timestamp()
                elif remote_status==sheep_remote.DENIED and check_status!='Online':
                    check_status,check_detail,checked=remote_status,'Die Kamera antwortete über UID. Medienzugriff gesperrt.',timestamp()
                if photo:
                    image_error=None
                if searched:
                    video_error=None
                    recording=clip
                if remote_status==sheep_remote.OK and video_error:
                    video_error='Archiv konnte über den UID-Fernzugriff nicht vollständig abgefragt werden.'
            db.execute("INSERT INTO stall_attempt(received,status,reason,source) VALUES(?,?,'','Fernzugriff')",
                       (timestamp(),remote_status))
            db.commit()
        if check_status=='Unbestätigt':
            check_detail=' '.join(filter(None,[image_error,remote_status])) or check_detail
        db.execute("INSERT INTO stall_attempt(received,status,reason,source) VALUES(?,?,?,'Kamerastatus')",
                   (checked,check_status,check_detail))
        db.commit()
        sheep_snapshot_queue.drain(directory,db,save_pending)
        if image_error:
            db.execute("INSERT INTO stall_attempt(received,status,reason) VALUES(?,'Abruf fehlgeschlagen',?)",
                       (timestamp(),image_error))
            db.commit()
        video_status = 'Keine neue abgeschlossene Aufnahme'
        if recording:
            try:
                sheep_video.analyze(db,directory,recording,timestamp(),archive)
                video_status = 'Video ausgewertet'
            except sheep_video.VideoError as exc:
                video_error=str(exc)
        if video_error:
            video_status='Videoabruf unvollständig'
        db.execute("INSERT INTO stall_attempt(received,status,reason,source) VALUES(?,?,?,'Videoarchiv')",
                   (timestamp(),video_status,video_error or ''))


if __name__ == '__main__':
    os.umask(0o077)
    directory = Path(sys.argv[1])
    if len(sys.argv) == 4 and sys.argv[3]=='video':
        try:
            data=sys.stdin.buffer.read(sheep_video.MAX_VIDEO+1)
            start=dt.datetime.fromisoformat(sys.argv[2])
            key=json.dumps(['Handy',hashlib.sha256(data).hexdigest(),sys.argv[2]])
            with sqlite3.connect(directory/'herdenbuch.sqlite',timeout=8) as db:
                db.execute('PRAGMA foreign_keys=ON')
                index=sheep_video.analyze(db,directory,(data,'mp4',key,'Handyvideo',start),timestamp(),archive)
            print(json.dumps({'id':index}))
        except (sheep_video.VideoError,CaptureError) as exc:
            print(json.dumps({'error':str(exc)}))
    elif len(sys.argv)==4 and sys.argv[3] in ('learning','identity'):
        try:
            data=sys.stdin.buffer.read(LIMIT+1)
            if len(data)>LIMIT:
                raise CaptureError('Lernbild überschreitet 8 MiB.')
            if sys.argv[3]=='identity':
                from PIL import ImageOps
                with Image.open(io.BytesIO(data)) as original:
                    if original.format not in ('JPEG','PNG') or original.width*original.height>32_000_000:
                        raise CaptureError('JPEG oder PNG bis 32 Megapixel erforderlich.')
                    # Keep an original JPEG byte-for-byte when no orientation correction is needed.
                    if original.format!='JPEG' or original.getexif().get(274,1)!=1:
                        converted=io.BytesIO()
                        ImageOps.exif_transpose(original).convert('RGB').save(converted,format='JPEG',quality=94)
                        data=converted.getvalue()
            if data.startswith(b'\x89PNG\r\n\x1a\n'):
                with Image.open(io.BytesIO(data)) as original:
                    if original.width*original.height>32_000_000:
                        raise CaptureError('Bildauflösung zu groß.')
                    converted=io.BytesIO()
                    original.convert('RGB').save(converted,format='JPEG',quality=92)
                    data=converted.getvalue()
            with sqlite3.connect(directory/'herdenbuch.sqlite',timeout=8) as db:
                db.execute('PRAGMA foreign_keys=ON')
                index=archive(db,directory,data,timestamp(),'Vergleichsfoto' if sys.argv[3]=='identity' else 'Lernbild',sys.argv[2])
                if sys.argv[3]=='learning':db.execute('INSERT OR IGNORE INTO stall_learning_image(frame,observed) VALUES(?,?)',(index,sys.argv[2]))
            print(json.dumps({'id':index}))
        except (CaptureError,OSError,Image.DecompressionBombError) as exc:
            print(json.dumps({'error':str(exc) if isinstance(exc,CaptureError) else 'Lernbild konnte nicht gelesen werden.'}))
    elif len(sys.argv) == 3:
        try:
            with sqlite3.connect(directory / 'herdenbuch.sqlite', timeout=8) as db:
                db.execute('PRAGMA foreign_keys=ON')
                index = archive(db, directory, sys.stdin.buffer.read(LIMIT+1), timestamp(), 'Handy', sys.argv[2])
            print(json.dumps({'id': index}))
        except CaptureError as exc:
            print(json.dumps({'error': str(exc)}))
    else:
        result=run(directory, json.load(sys.stdin))
        if result is not None:
            print(json.dumps({'mediaComplete':result}))
