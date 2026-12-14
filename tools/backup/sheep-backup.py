"""Sichert alle Herdenbucheinträge samt Originalfotos in einer SQLite-Datei."""
from contextlib import closing
import sys
import datetime as dt
import filecmp
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
from zoneinfo import ZoneInfo


def database_version(database):
    identity, = database.execute('SELECT identity FROM ledger').fetchone()
    revision, = database.execute('SELECT coalesce(max(id),0) FROM entry').fetchone()
    schema = 2 if database.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observation'").fetchone() else 1
    version = {'identity': identity, 'revision': revision, 'schema': schema}
    if database.execute("SELECT 1 FROM sqlite_master WHERE name='stall_version'").fetchone():
        version.update(schema=3, stall=database.execute('SELECT revision FROM stall_version').fetchone()[0])
    if database.execute("SELECT 1 FROM sqlite_master WHERE name='stall_clip'").fetchone():
        version['schema'] = 4
    if database.execute("SELECT 1 FROM sqlite_master WHERE name='stall_water_result'").fetchone():
        version['schema'] = 5
    if database.execute("SELECT 1 FROM sqlite_master WHERE name='stall_learning_image'").fetchone():
        version['schema'] = 6
    if database.execute("SELECT 1 FROM sqlite_master WHERE name='stall_area'").fetchone():
        version['schema'] = 7
    if database.execute("SELECT 1 FROM sqlite_master WHERE name='stall_training'").fetchone():
        version['schema'] = 8
    if any(row[1] == 'body_box' for row in database.execute('PRAGMA table_info(stall_review)')):
        version['schema'] = 9
    if any(row[1] == 'deleted_at' for row in database.execute('PRAGMA table_info(stall_animal)')):
        version['schema'] = 10
    if database.execute("SELECT 1 FROM sqlite_master WHERE name='stall_count_reference'").fetchone():
        version['schema'] = 11
    if database.execute("SELECT 1 FROM sqlite_master WHERE name='stall_level_mark'").fetchone():
        version['schema'] = 12
    if database.execute("SELECT 1 FROM sqlite_master WHERE name='stall_example_name'").fetchone():
        version['schema'] = 13
    if database.execute("SELECT 1 FROM sqlite_master WHERE name='stall_level_learning'").fetchone():
        version['schema'] = 14
    return version


def backup_images(snapshot, directory, drive, target, receipt, version, returned):
    # Images are immutable. Publish every new object before the snapshot referencing it.
    marks = {'imageThrough':0,'clipThrough':0}
    if version['schema'] < 3:
        return marks
    batches = [('imageThrough','bilder',"SELECT id,digest,'jpg' FROM stall_attempt WHERE id>? AND digest IS NOT NULL ORDER BY id",
                'SELECT jpeg FROM image WHERE digest=?')]
    if version['schema']>=4:
        batches.append(('clipThrough','videos','SELECT id,digest,format FROM stall_clip WHERE id>? ORDER BY id',
                        'SELECT bytes FROM clip WHERE digest=?'))
    if version['schema']>=8:
        batches.append(('identityOriginalThrough','vergleichsoriginale','SELECT id,digest,format FROM stall_identity_original WHERE id>? ORDER BY id',
                        'SELECT bytes FROM identity_original WHERE digest=?'))
    with sqlite3.connect(snapshot) as db, sqlite3.connect((directory / 'stallbilder.sqlite').as_uri()+'?mode=ro', uri=True) as images:
        for mark, folder, references, lookup in batches:
            marks[mark] = receipt.get(mark,0) if receipt.get('identity')==version['identity'] else 0
            for index, digest, suffix in db.execute(references,(marks[mark],)):
                relative = f'{folder}/{digest[:2]}/{digest}.{suffix}'
                row = images.execute(lookup,(digest,)).fetchone()
                if not row or hashlib.sha256(row[0]).hexdigest()!=digest:
                    raise RuntimeError('Original fehlt im Stallarchiv oder Prüfsumme abweichend.')
                original = returned.parent / 'original'
                original.write_bytes(row[0])
                remote = f'{target}/{relative}'
                subprocess.run([*drive,'copyto','--checksum',str(original),remote],check=True)
                returned.unlink(missing_ok=True)
                subprocess.run([*drive,'copyto',remote,str(returned)],check=True)
                with returned.open('rb') as downloaded:
                    if hashlib.file_digest(downloaded,'sha256').hexdigest()!=digest:
                        raise RuntimeError('Medien-Rückleseprobe fehlgeschlagen.')
                marks[mark] = index
    return marks


def backup(directory, drive, target):
    source_file = directory / 'herdenbuch.sqlite'
    receipt_file = directory / 'drive.json'
    try:
        receipt = json.loads(receipt_file.read_text())
    except (FileNotFoundError, ValueError):
        receipt = {}
    with tempfile.TemporaryDirectory(dir=directory) as work:
        snapshot = Path(work) / 'herdenbuch.sqlite'
        returned = Path(work) / 'rueckprobe.sqlite'
        source = sqlite3.connect(source_file.as_uri() + '?mode=ro', uri=True)
        try:
            version = database_version(source)
            if all(receipt.get(k) == v for k, v in version.items()):
                return
            with sqlite3.connect(snapshot) as destination:
                source.backup(destination, pages=256)
                version = database_version(destination)
                if destination.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                    raise RuntimeError('SQLite-Integritätsprüfung fehlgeschlagen.')
        finally:
            source.close()
        through = backup_images(snapshot, directory, drive, target, receipt, version, Path(work) / 'bildprobe.jpg')
        day = dt.datetime.now(ZoneInfo('Europe/Vienna')).date()
        object_path = f'{target}/Herdenbuch-{day}.sqlite'
        subprocess.run([*drive, 'copyto', '--checksum', str(snapshot), object_path], check=True)
        subprocess.run([*drive, 'copyto', object_path, str(returned)], check=True)
        if not filecmp.cmp(snapshot, returned, shallow=False):
            raise RuntimeError('Rückleseprobe von Google Drive fehlgeschlagen.')
        receipt = dict(version, **through, checked=dt.datetime.now(dt.timezone.utc).isoformat(), file=object_path)
        temporary = Path(work) / 'quittung.json'
        temporary.write_text(json.dumps(receipt)+'\n')
        os.replace(temporary, receipt_file)
        print(f'Herdenbuch bis Eintrag {version["revision"]} mit Google Drive bytegleich geprüft.')


def animal_version(database):
    # Camera imports change stall_version even when no animal has changed.
    identity, versions, updated = database.execute("""
        SELECT (SELECT identity FROM ledger), coalesce(sum(version),0), max(updated)
        FROM stall_animal""").fetchone()
    return dict(identity=identity, versions=versions, updated=updated)


def read_receipt(path):
    try:
        data = json.loads(path.read_text())
        return data if isinstance(data, dict) else {}
    except (FileNotFoundError, ValueError):
        return {}


def write_receipt(path, version, filename, work):
    temporary = work / 'receipt.json'
    receipt = dict(version, checked=dt.datetime.now(dt.timezone.utc).isoformat(), file=filename)
    temporary.write_text(json.dumps(receipt)+'\n')
    os.replace(temporary, path)


def backup_animals(directory, drive, target):
    """Keep ledger snapshots independently of the slower media transfer."""
    folder = directory / 'sicherung' / 'Tierkartei'
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    local_receipt = folder / 'lokal.json'
    drive_receipt = folder / 'drive.json'
    local = read_receipt(local_receipt)
    remote = read_receipt(drive_receipt)
    with tempfile.TemporaryDirectory(dir=folder) as temp:
        work = Path(temp)
        source_file = directory / 'herdenbuch.sqlite'
        with closing(sqlite3.connect(source_file.as_uri()+'?mode=ro', uri=True)) as source:
            version = animal_version(source)
            snapshot = folder / Path(local.get('file') or '').name
            if not snapshot.is_file() or any(local.get(k) != v for k,v in version.items()):
                pending = work / 'stand.sqlite'
                with closing(sqlite3.connect(pending)) as destination:
                    source.backup(destination, pages=256)
                    destination.execute('PRAGMA journal_mode=DELETE')
                    version = animal_version(destination)
                    if destination.execute('PRAGMA integrity_check').fetchall() != [('ok',)] or \
                            destination.execute('PRAGMA foreign_key_check').fetchone():
                        raise RuntimeError('Tierkartei enthält ungültige Daten oder Verweise.')
                stamp = dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
                snapshot = folder / f'Tierkartei-{stamp}-{version["versions"]}.sqlite'
                os.replace(pending, snapshot)
                write_receipt(local_receipt, version, snapshot.name, work)
                for previous in sorted(folder.glob('Tierkartei-*.sqlite'), reverse=True)[10:]:
                    if previous != snapshot:
                        previous.unlink()
        object_path = f'{target}/Tierkartei/{snapshot.name}'
        if remote.get('file') == object_path and all(remote.get(k) == v for k,v in version.items()):
            return
        returned = work / 'rueckprobe.sqlite'
        subprocess.run([*drive, 'copyto', '--checksum', str(snapshot), object_path], check=True)
        subprocess.run([*drive, 'copyto', object_path, str(returned)], check=True)
        if not filecmp.cmp(snapshot, returned, shallow=False):
            raise RuntimeError('Tierkartei auf Google Drive weicht von der lokalen Sicherung ab.')
        write_receipt(drive_receipt, version, object_path, work)
        print(f'{snapshot.name} lokal und auf Google Drive bytegleich geprüft.')


if __name__ == '__main__':
    os.umask(0o077)
    home = Path.home()
    drive = [str(home / '.local/bin/rclone'), '--config', str(home / '.config/home-automation/recovery-rclone.conf'),
             '--drive-root-folder-id', os.environ['SCHAFZUCHT_DRIVE_ORDNER']]
    run = backup_animals if sys.argv[1:] == ['--tierkartei'] else backup
    run(home / '.node-red-instances/1880/schafzucht', drive, 'homeauto-drive:Schafzucht')
