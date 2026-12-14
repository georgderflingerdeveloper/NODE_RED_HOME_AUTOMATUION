"""Hold a complete camera JPEG locally while the network session finishes."""
import sqlite3


def stage(directory, received, jpeg):
    if not (jpeg.startswith(b'\xff\xd8\xff') and jpeg.endswith(b'\xff\xd9') and len(jpeg)<=8*1024*1024):
        return False
    with sqlite3.connect(directory/'stallbilder.sqlite',timeout=8) as blobs:
        blobs.execute('CREATE TABLE IF NOT EXISTS pending_snapshot(received TEXT PRIMARY KEY, jpeg BLOB NOT NULL)')
        blobs.execute('INSERT OR IGNORE INTO pending_snapshot VALUES(?,?)',(received,jpeg))
    return True


def drain(directory,ledger,save):
    # Commit the ledger before acknowledging the queue. A restart can replay the
    # same reception time without manufacturing another camera observation.
    with sqlite3.connect(directory/'stallbilder.sqlite',timeout=8) as blobs:
        if not blobs.execute("SELECT 1 FROM sqlite_master WHERE name='pending_snapshot'").fetchone():
            return
        while True:
            row=blobs.execute('SELECT received,jpeg FROM pending_snapshot ORDER BY received LIMIT 1').fetchone()
            if not row:
                return
            received,jpeg=row
            if not ledger.execute("SELECT 1 FROM stall_attempt WHERE source='Reolink' AND received=? LIMIT 1",(received,)).fetchone():
                save(jpeg,received)
                ledger.commit()
            blobs.execute('DELETE FROM pending_snapshot WHERE received=?',(received,))
            blobs.commit()
