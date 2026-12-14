"""Archive only media exported for the shared Stall channel by the official client."""
import datetime as dt
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import time
from zoneinfo import ZoneInfo

import av
import sheep_video

ZONE = ZoneInfo('Europe/Vienna')
PHOTO = re.compile(r'Hub-Stall-(\d{8}_\d{6})\.jpg')
VIDEO = re.compile(r'Hub-\d+-Stall-\d+-(\d{14})-(\d{14})\.mp4')


def duration(data):
    with av.open(io.BytesIO(data), format='mov', options={'enable_drefs':'0','protocol_whitelist':'pipe'}) as clip:
        stream = clip.streams.video[0]
        if stream.width * stream.height > 16_000_000:
            raise ValueError('Videoauflösung')
        first = last = None
        for frame in clip.decode(stream):
            if frame.time is not None:
                if first is None:
                    first = frame.time
                last = frame.time
        if first is None:
            raise ValueError('Videobild fehlt')
        return last - first + (1 / float(stream.average_rate) if stream.average_rate else 0)


def recent_clips(folder):
    # The stream number precedes the timestamp. Sorting filenames hides all 4K clips.
    files = (file for file in folder.glob('Hub-*-Stall-*.mp4') if VIDEO.fullmatch(file.name))
    return sorted(files, key=lambda file: file.stat().st_mtime, reverse=True)[:12]


def request_clear(directory, now, poll_minutes=10):
    # Match the wall-clock slots used by Node-RED. A delayed poll must not skip the
    # next slot, and retries or service restarts in this slot use the lighter stream.
    interval = poll_minutes * 60
    marker = directory / 'letzter-klar-abruf'
    if marker.exists() and marker.stat().st_mtime // interval == now // interval:
        return False
    marker.touch(mode=0o600)
    return True


def import_exports(db, directory, archive, capture_error=ValueError):
    root = Path.home()
    received = sheep_video.utc_string(dt.datetime.now(dt.timezone.utc))
    for file in sorted((root/'Bilder/reolink').glob('Hub-Stall-*.jpg'), reverse=True)[:3]:
        match = PHOTO.fullmatch(file.name)
        if not match or file.stat().st_size > 8*1024*1024:
            continue
        data = file.read_bytes()
        if db.execute('SELECT 1 FROM stall_attempt WHERE digest=?',(hashlib.sha256(data).hexdigest(),)).fetchone():
            continue
        stamp = dt.datetime.strptime(match[1],'%Y%m%d_%H%M%S').replace(tzinfo=ZONE)
        try:
            archive(db,directory,data,received,'Reolink',sheep_video.utc_string(stamp))
            db.commit()
        except (ValueError,OSError,RuntimeError,capture_error):
            continue
    statuses=[]
    for file in recent_clips(root/'Downloads/reolink'):
        match = VIDEO.fullmatch(file.name)
        if not match or time.time()-file.stat().st_mtime<2:
            continue
        key=json.dumps(['Reolink-Hub','Stall',file.name],separators=(',',':'))
        if db.execute('SELECT 1 FROM stall_clip WHERE recording=?',(key,)).fetchone():
            continue
        if not 0<file.stat().st_size<=sheep_video.MAX_VIDEO:
            continue
        start,end=[dt.datetime.strptime(v,'%Y%m%d%H%M%S').replace(tzinfo=ZONE) for v in match.groups()]
        try:
            data=file.read_bytes()
            length=duration(data)
            expected=(end-start).total_seconds()
            partial=length < max(expected*.9,expected-2)
            label=file.name+(' · Teilaufnahme' if partial else '')
            sheep_video.analyze(db,directory,(data,'mp4',key,label,start),received,archive)
            statuses.append(('Teilaufnahme' if partial else 'Video ausgewertet')+f' · {length:.1f} s dekodiert')
        except (ValueError,RuntimeError,OSError,IndexError,av.error.FFmpegError,sheep_video.VideoError,capture_error):
            statuses.append('Video konnte nicht vollständig gelesen werden.')
        if len(statuses)>=3:
            break
    return statuses


def collect(db,directory,archive,capture_error,poll_minutes):
    result={}
    try:
        command = ['node', str(Path(__file__).with_name('sheep-hub-client.cjs'))]
        if request_clear(directory,time.time(),poll_minutes):
            command.append('--clear')
        job=subprocess.run(command,capture_output=True,timeout=430,check=True)
        result=json.loads(job.stdout)
    except (OSError,ValueError,subprocess.SubprocessError):
        pass
    statuses=import_exports(db,directory,archive,capture_error)
    when=sheep_video.utc_string(dt.datetime.now(dt.timezone.utc))
    online=result.get('clip') or result.get('photo')
    rows=[('Kamerastatus','Online' if online else 'Unbestätigt',
           'Freigabe Hub / Stall · neue Mediendatei empfangen.' if online else 'Über die Freigabe wurde bei diesem Versuch keine neue Datei bestätigt.'),
          ('Videoarchiv',statuses[0] if statuses else 'Kein neues Video archiviert',' · '.join(statuses[1:]))]
    db.executemany('INSERT INTO stall_attempt(received,source,status,reason) VALUES(?,?,?,?)',[(when,*r) for r in rows])
    # A usable clip also supplies photos. A snapshot alone cannot clear a failed video transfer.
    complete_video=any(status.startswith('Video ausgewertet') for status in statuses)
    return bool((result.get('clip') and complete_video) or (result.get('photo') and result.get('noNewClip')))
