"""Read recent Reolink recordings and sample real video presentation timestamps."""
import datetime as dt
import hashlib
import io
import json
import sqlite3
import time

import requests
from urllib3.exceptions import HTTPError as StreamError
from zoneinfo import ZoneInfo

import av

MAX_VIDEO = 32 * 1024 * 1024
VIENNA = ZoneInfo('Europe/Vienna')


class VideoError(Exception):
    pass


def reolink_time(instant):
    return dict(zip(('year','mon','day','hour','min','sec'), instant.timetuple()[:6]))


def local_time(fields):
    return dt.datetime(*(int(fields[key]) for key in ('year','mon','day','hour','min','sec')), tzinfo=VIENNA)


def utc_string(instant):
    return instant.astimezone(dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')


def read_recording(response):
    """Retain a complete MP4 or complete FLV recordings within the byte limit."""
    length_header=response.headers.get('Content-Length')
    length=int(length_header) if isinstance(length_header,str) and length_header.isdecimal() else None
    if length is not None and length>MAX_VIDEO:
        raise VideoError('Video überschreitet 32 MiB.')
    stream = response.raw
    prefix = stream.read(9)
    if prefix[:3] == b'FLV':
        if int.from_bytes(prefix[5:9], 'big') != 9:
            raise VideoError('Unbekannter Videokopf.')
        initial_size = stream.read(4)
        if len(initial_size)!=4:
            raise VideoError('Unvollständiger Videokopf.')
        result = bytearray(prefix + initial_size)
        while True:
            tag = stream.read(11)
            if not tag:
                break
            if len(tag)!=11:
                raise VideoError('Videotransfer unterbrochen.')
            size = int.from_bytes(tag[1:4], 'big')
            if len(result)+size+15>MAX_VIDEO:
                raise VideoError('Videoausschnitt überschreitet 32 MiB.')
            payload = stream.read(size+4)
            if len(payload)!=size+4:
                raise VideoError('Videotransfer unterbrochen.')
            result.extend(tag+payload)
        if length is not None and len(result)!=length:
            raise VideoError('Videotransfer unterbrochen.')
        return bytes(result),'flv'
    if prefix[4:8]!=b'ftyp':
        raise VideoError('Die Kamera lieferte kein lesbares Video.')
    data = prefix+stream.read(MAX_VIDEO-len(prefix)+1)
    if len(data)>MAX_VIDEO:
        raise VideoError('Video überschreitet 32 MiB.')
    if length is not None and len(data)!=length:
        raise VideoError('Videotransfer unterbrochen.')
    return data,'mp4'


def latest_recording(db, session, url, token, channel):
    end = dt.datetime.now(VIENNA)
    search = dict(channel=channel, onlyStatus=0, StartTime=reolink_time(end-dt.timedelta(days=1)), EndTime=reolink_time(end))
    for stream in ('sub','main'):
        search['streamType']=stream
        with session.post(url, params={'cmd':'Search','token':token}, json=[{'cmd':'Search','action':0,'param':{'Search':search}}],
                          timeout=(20,45),allow_redirects=False) as response:
            if response.status_code!=200:
                raise VideoError('Aufnahmeliste nicht erreichbar.')
            answer = response.json()[0]
        if answer.get('code')!=0:
            if stream=='sub':
                continue
            raise VideoError('Kamera hat die Archivsuche abgewiesen.')
        files = []
        for item in answer.get('value',{}).get('SearchResult',{}).get('File') or []:
            name=item.get('name') or item.get('Name')
            if not isinstance(name,str) or not name or len(name)>1024:
                continue
            start=local_time(item['StartTime'])
            if local_time(item['EndTime'])<=end and start<=end:
                files.append((start,name))
        for start,name in sorted(files,reverse=True):
            key=json.dumps([url,channel,stream,name,utc_string(start)],separators=(',',':'))
            if db.execute('SELECT 1 FROM stall_clip WHERE recording=?',(key,)).fetchone():
                continue
            params={'channel':channel,'source':name,'output':'aufnahme.mp4',
                    'start':start.strftime('%Y%m%d%H%M%S'),'token':token}
            # Firmware differs in which CGI it exposes for recordings. Both requests are read-only.
            for command in ('Playback','Download'):
                try:
                    with session.get(url,params={**params,'cmd':command},timeout=(20,60),
                                     stream=True,allow_redirects=False) as response:
                        if response.status_code in (401,403):
                            raise PermissionError()
                        if response.status_code!=200:
                            raise VideoError(f'Videoabruf meldet HTTP {response.status_code}.')
                        data,kind=read_recording(response)
                        break
                except PermissionError:
                    raise VideoError('Gerätezugang zum Videoarchiv abgewiesen.') from None
                except (requests.RequestException,StreamError,OSError,VideoError) as error:
                    if command=='Download':
                        if isinstance(error,VideoError):
                            raise
                        raise VideoError('Videotransfer nach zweitem Abruf unterbrochen.') from None
                    time.sleep(2)
            return data,kind,key,name,start
        if files:
            break
    return None


def samples(data,kind,*,detail=False):
    if not data or len(data)>MAX_VIDEO or kind not in ('mp4','flv'):
        raise VideoError('MP4 oder FLV bis 32 MiB erforderlich.')
    result=[]
    try:
        # Force the expected demuxer. Uploaded containers may only read their own bytes.
        with av.open(io.BytesIO(data),format='mov' if kind=='mp4' else 'flv',
                     options={'enable_drefs':'0','protocol_whitelist':'pipe'}) as container:
            video=container.streams.video[0]
            if not 0 < video.width*video.height <= 16_000_000:
                raise VideoError('Ungeeignete Videoauflösung.')
            video.thread_count=2
            # Short main-stream exports need a second observation for temporal support.
            detailed = detail and video.width >= 1920 and video.height >= 1080
            interval, limit = (1, 5) if detailed else (4, 16)
            first=None
            for index,frame in enumerate(container.decode(video)):
                if index>=3600 or len(result)==limit:
                    break
                if frame.pts is None or frame.time_base is None:
                    continue
                time=float(frame.pts*frame.time_base)
                if first is None:
                    first=time
                offset=time-first
                if offset < len(result)*interval:
                    continue
                jpg=io.BytesIO()
                frame.to_image().save(jpg,format='JPEG',quality=90)
                result.append((round(offset*1000),jpg.getvalue()))
    except (av.error.FFmpegError, IndexError, ValueError, OSError):
        raise VideoError('Video konnte nicht dekodiert werden.') from None
    if not result:
        raise VideoError('Keine Videobilder mit Zeitstempel gefunden.')
    return result


def analyze(db,directory,recording,received,archive):
    data,kind,key,name,start=recording
    digest=hashlib.sha256(data).hexdigest()
    existing=db.execute('SELECT id FROM stall_clip WHERE recording=?',(key,)).fetchone()
    if existing:
        return db.execute('SELECT frame FROM stall_clip_sample WHERE clip=? ORDER BY offset_ms LIMIT 1',existing).fetchone()[0]
    pictures=samples(data,kind,detail=json.loads(key)[0]=='Reolink-Hub')
    with sqlite3.connect(directory/'stallbilder.sqlite',timeout=8) as blobs:
        blobs.execute('CREATE TABLE IF NOT EXISTS clip(digest TEXT PRIMARY KEY, bytes BLOB NOT NULL)')
        blobs.execute('INSERT OR IGNORE INTO clip VALUES(?,?)',(digest,data))
    frames=[]
    source='Handyvideobild' if json.loads(key)[0]=='Handy' else 'Videobild'
    for offset,jpeg in pictures:
        observed=utc_string(start+dt.timedelta(milliseconds=offset))
        frame=archive(db,directory,jpeg,received,source,observed)
        db.commit()
        frames.append((offset,frame))
    with db:
        db.execute('INSERT OR IGNORE INTO stall_clip(recording,name,started,digest,format) VALUES(?,?,?,?,?)',
                   (key,name,utc_string(start),digest,kind))
        clip=db.execute('SELECT id FROM stall_clip WHERE recording=?',(key,)).fetchone()[0]
        db.executemany('INSERT OR IGNORE INTO stall_clip_sample(clip,offset_ms,frame) VALUES(?,?,?)',
                       [(clip,offset,frame) for offset,frame in frames])
    return frames[0][1]
