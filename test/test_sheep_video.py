import datetime as dt
import io
from pathlib import Path
import sqlite3
import sys
import unittest
from unittest.mock import MagicMock
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'nodes'))
import sheep_video as video


class Recordings(unittest.TestCase):
    def test_reads_mp4_with_size_limit(self):
        blob=b'\0\0\0\x18ftypisom'+b'\0'*20
        response=MagicMock(raw=io.BytesIO(blob),headers={'Content-Length':str(len(blob))})
        self.assertEqual(video.read_recording(response),(blob,'mp4'))
        response.raw=io.BytesIO(blob)
        response.headers={'Content-Length':str(video.MAX_VIDEO+1)}
        with self.assertRaises(video.VideoError):
            video.read_recording(response)

    def test_reads_complete_flv_tags_only(self):
        head=b'FLV\x01\x01\0\0\0\x09'+bytes(4)
        def tag(ms):
            return b'\x09\0\0\x01'+ms.to_bytes(3,'big')+bytes(4)+b'x'+(12).to_bytes(4,'big')
        data=head+tag(0)+tag(12000)
        self.assertEqual(video.read_recording(MagicMock(raw=io.BytesIO(data+tag(14000)))),(data+tag(14000),'flv'))
        with self.assertRaises(video.VideoError):
            video.read_recording(MagicMock(raw=io.BytesIO(data[:-1])))

    def test_reuses_recording_key_and_download_fallback(self):
        session=MagicMock()
        start=dt.datetime.now(video.VIENNA)-dt.timedelta(hours=1)
        file={'name':'clip.mp4','StartTime':video.reolink_time(start),'EndTime':video.reolink_time(start+dt.timedelta(seconds=10))}
        response=session.post.return_value.__enter__.return_value
        response.status_code=200;response.json.return_value=[{'code':0,'value':{'SearchResult':{'File':[file]}}}]
        bad,good=MagicMock(),MagicMock()
        bad.__enter__.return_value.status_code=404
        blob=b'\0\0\0\x18ftypisom'+bytes(24)
        good.__enter__.return_value=MagicMock(status_code=200,raw=io.BytesIO(blob),headers={})
        session.get.side_effect=[bad,good]
        with sqlite3.connect(':memory:') as db:
            db.execute('CREATE TABLE stall_clip(recording TEXT)')
            data,fmt,key,_,_=video.latest_recording(db,session,'https://camera/api','test',0)
            self.assertEqual((data,fmt),(blob,'mp4'))
            db.execute('INSERT INTO stall_clip VALUES(?)',(key,))
            self.assertIsNone(video.latest_recording(db,session,'https://camera/api','test',0))
        self.assertEqual([c.kwargs['params']['cmd'] for c in session.get.call_args_list],['Playback','Download'])


if __name__=='__main__':
    unittest.main()

class InterruptedConnections(unittest.TestCase):
    def test_short_mp4_is_not_archived(self):
        blob=b'\0\0\0\x18ftypisom'+bytes(64)
        response=MagicMock(raw=io.BytesIO(blob[:-8]),headers={'Content-Length':str(len(blob))})
        with self.assertRaisesRegex(video.VideoError,'unterbrochen'):
            video.read_recording(response)

    def test_photo_survives_interrupted_processing(self):
        import tempfile
        import sheep_snapshot_queue as pending
        with tempfile.TemporaryDirectory() as work, sqlite3.connect(':memory:') as ledger:
            directory=Path(work)
            ledger.execute('CREATE TABLE stall_attempt(received TEXT,source TEXT)')
            jpeg=bytes.fromhex('ffd8ff00ffd9')
            self.assertTrue(pending.stage(directory,'test-time',jpeg))
            with self.assertRaises(OSError):
                pending.drain(directory,ledger,MagicMock(side_effect=OSError()))
            def save(data,received):
                self.assertEqual(data,jpeg)
                ledger.execute("INSERT INTO stall_attempt VALUES(?,'Reolink')",(received,))
            pending.drain(directory,ledger,save)
            pending.stage(directory,'test-time',jpeg)
            pending.drain(directory,ledger,MagicMock(side_effect=AssertionError()))
            self.assertEqual(ledger.execute('select count(*) from stall_attempt').fetchone()[0],1)


class HubResolution(unittest.TestCase):
    def test_clear_once_per_poll_slot_even_after_restart_or_late_start(self):
        import os
        import tempfile
        import time
        import sheep_hub as hub
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            self.assertTrue(hub.request_clear(folder, time.time()))
            marker = folder/'letzter-klar-abruf'
            start = int(marker.stat().st_mtime // 600) * 600
            os.utime(marker,(start+17,start+17))
            self.assertFalse(hub.request_clear(folder, start+137))
            self.assertFalse(hub.request_clear(folder, start+599.99))
            self.assertTrue(hub.request_clear(folder, start+600))
            os.utime(marker,(start+602,start+602))
            self.assertFalse(hub.request_clear(folder, start+720))
            self.assertTrue(hub.request_clear(folder, start+1200))

    def test_clear_download_is_not_hidden_by_fluent_filenames(self):
        import os
        import tempfile
        import sheep_hub as hub
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            for i in range(15):
                f = folder/f'Hub-2-Stall-1-202601011200{i:02}-20260101120100.mp4'
                f.touch()
                os.utime(f, (100+i,100+i))
            high = folder/'Hub-2-Stall-0-20260101120100-20260101120104.mp4'
            high.touch()
            (folder/'Hub-2-Stall-0-incomplete.mp4').touch()
            files = hub.recent_clips(folder)
            self.assertEqual(len(files), 12)
            self.assertEqual(files[0], high)

    def test_detail_frames_are_bounded_and_do_not_change_standard_recordings(self):
        from unittest.mock import patch
        container = MagicMock()
        container.streams.video[0].width = 3840
        container.streams.video[0].height = 2160
        frames = [MagicMock(pts=i, time_base=1) for i in range(10)]
        container.decode.return_value = frames
        with patch.object(video.av, 'open') as opened:
            opened.return_value.__enter__.return_value = container
            def offsets(detail):
                return [t for t, _ in video.samples(b'fixture', 'mp4', detail=detail)]
            self.assertEqual(offsets(True), [0, 1000, 2000, 3000, 4000])
            self.assertEqual(offsets(False), [0, 4000, 8000])
            container.streams.video[0].width = 640
            self.assertEqual(offsets(True), [0, 4000, 8000])
