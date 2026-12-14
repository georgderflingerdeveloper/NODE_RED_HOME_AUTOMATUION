"""Read-only UID fallback for a snapshot and one completed Reolink SD recording."""
import datetime as dt
import json
import logging
import os
from pathlib import Path
import resource
import sqlite3
import subprocess
import sys
import tempfile

import sheep_video
import sheep_snapshot_queue

DENIED = 'UID-Anmeldung abgewiesen (401)'
FAILED = 'UID-Fernzugriff fehlgeschlagen'
OK = 'UID-Anmeldung erfolgreich'


def camera_time(value):
    instant = dt.datetime.fromisoformat(value)
    return instant if instant.tzinfo else instant.replace(tzinfo=sheep_video.VIENNA)


def download(camera, config, ledger, dest):
    end = dt.datetime.now(sheep_video.VIENNA)
    start = end - dt.timedelta(days=1)
    for stream,quality in [('subStream','low'),('mainStream','high')]:
        files = camera.sd_card().files(start=start.replace(tzinfo=None),end=end.replace(tzinfo=None),
                                       stream_type=stream,sort='desc')
        for item in files:
            meta=item.info()
            if not meta.get('start_time') or not meta.get('end_time'):
                continue
            observed=camera_time(meta['start_time'])
            if not start<=observed<=camera_time(meta['end_time'])<=end:
                continue
            name=meta.get('file_name') or meta.get('path')
            if not name or (meta.get('size') or 0)>sheep_video.MAX_VIDEO:
                continue
            key=json.dumps([config['origin']+'/cgi-bin/api.cgi',config['channel'],('sub' if quality=='low' else 'main'),name,
                            sheep_video.utc_string(observed)],separators=(',',':'))
            if ledger.execute('SELECT 1 FROM stall_clip WHERE recording=?',(key,)).fetchone():
                continue
            path=item.download(dest/'recording.mp4',quality=quality,max_attempts=2,reconnect_retries=1,reconnect_delay=4,recv_timeout=45)
            if path.stat().st_size>sheep_video.MAX_VIDEO:
                raise ValueError('size')
            with path.open('rb') as file:
                if file.read(8)[4:]!=b'ftyp':
                    raise ValueError('format')
            (dest/'clip.json').write_text(json.dumps([key,name,sheep_video.utc_string(observed)]))
            return
        if files:
            return


def fetch(config,directory,dest):
    from pyneolink import Camera
    from pyneolink.core.bc import ProtocolError
    logging.disable(logging.CRITICAL)
    def status(value):
        (dest/'status').write_text(value)
    status(FAILED)
    try:
        with Camera(uid=config['uid'],username=config['user'],password=config['password'],name='stall',
                    channel_id=config['channel'],timeout=35,state_path=None) as camera:
            status(OK)
            if config['wantPhoto']:
                try:
                    photo=camera.snapshot(retry_on_timeout=False,reconnect_retries=0)
                    received=sheep_video.utc_string(dt.datetime.now(dt.timezone.utc))
                    if sheep_snapshot_queue.stage(directory,received,photo):
                        (dest/'received').touch()
                except Exception:
                    pass  # The SD archive remains independently accessible on some firmware.
            if config['wantVideo']:
                with sqlite3.connect((directory/'herdenbuch.sqlite').as_uri()+'?mode=ro',uri=True) as db:
                    download(camera,config,db,dest)
                (dest/'searched').touch()
    except ProtocolError as error:
        if '401' in str(error):
            status(DENIED)


def retrieve(config,directory,want_photo,want_video):
    with tempfile.TemporaryDirectory(dir=directory) as work:
        dest=Path(work)
        try:
            subprocess.run([sys.executable,__file__,str(directory),work],
                           input=json.dumps(dict(config,wantPhoto=want_photo,wantVideo=want_video)).encode(),
                           stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=200,check=False)
        except subprocess.TimeoutExpired:
            pass  # A snapshot received before a stalled archive transfer is still usable.
        status=(dest/'status').read_text() if (dest/'status').is_file() else FAILED
        photo=(dest/'received').is_file()
        recording=None
        if (dest/'clip.json').is_file():
            key,name,start=json.loads((dest/'clip.json').read_text())
            recording=((dest/'recording.mp4').read_bytes(),'mp4',key,name,camera_time(start))
        return status,photo,recording,(dest/'searched').is_file()


if __name__=='__main__':
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_FSIZE,(sheep_video.MAX_VIDEO,sheep_video.MAX_VIDEO))
    fetch(json.load(sys.stdin),Path(sys.argv[1]),Path(sys.argv[2]))
