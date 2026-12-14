"""Rebuild stallbilder.sqlite alongside a downloaded ledger using its Drive bilder/ folder."""
import argparse
import hashlib
from pathlib import Path
import sqlite3

def restore(ledger, folder):
    with sqlite3.connect(ledger.resolve().as_uri()+'?mode=ro', uri=True) as source, sqlite3.connect(ledger.with_name('stallbilder.sqlite')) as archive:
        archive.execute('CREATE TABLE IF NOT EXISTS image(digest TEXT PRIMARY KEY, jpeg BLOB NOT NULL)')
        count = 0
        for digest, in source.execute('SELECT digest FROM stall_attempt WHERE digest IS NOT NULL'):
            data = (folder / digest[:2] / (digest+'.jpg')).read_bytes()
            if hashlib.sha256(data).hexdigest() != digest:
                raise ValueError('Bildprüfsumme fehlerhaft: '+digest)
            archive.execute('INSERT OR REPLACE INTO image VALUES(?,?)', (digest, data))
            count += 1
        if source.execute("SELECT 1 FROM sqlite_master WHERE name='stall_clip'").fetchone():
            archive.execute('CREATE TABLE IF NOT EXISTS clip(digest TEXT PRIMARY KEY,bytes BLOB NOT NULL)')
            for digest,suffix in source.execute('SELECT DISTINCT digest,format FROM stall_clip'):
                data=(folder.parent/'videos'/digest[:2]/(digest+'.'+suffix)).read_bytes()
                if hashlib.sha256(data).hexdigest()!=digest:
                    raise ValueError('Videoprüfsumme fehlerhaft: '+digest)
                archive.execute('INSERT OR REPLACE INTO clip VALUES(?,?)',(digest,data))
                count+=1
        return count

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('ledger', type=Path)
    parser.add_argument('bilder', type=Path)
    args = parser.parse_args()
    print(restore(args.ledger, args.bilder), 'Originale wiederhergestellt und geprüft.')
