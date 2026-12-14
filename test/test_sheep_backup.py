"""Isolated test of the animal snapshots and their Drive receipts."""
import json
from pathlib import Path
import runpy
import shutil
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

backup = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'tools/backup/sheep-backup.py'))


class AnimalSnapshots(unittest.TestCase):
    def test_fill_level_learning_changes_backup_schema(self):
        with sqlite3.connect(':memory:') as db:
            db.executescript("""
                CREATE TABLE ledger(identity TEXT);
                INSERT INTO ledger VALUES('test');
                CREATE TABLE entry(id INTEGER PRIMARY KEY);
                CREATE TABLE stall_example_name(name TEXT);
            """)
            self.assertEqual(backup['database_version'](db)['schema'], 13)
            db.execute("CREATE VIEW stall_level_learning AS SELECT 1 AS active")
            self.assertEqual(backup['database_version'](db)['schema'], 14)

    def test_local_copy_and_verified_remote(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            source = sqlite3.connect(directory / 'herdenbuch.sqlite')
            self.addCleanup(source.close)
            source.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE ledger(identity TEXT);
                INSERT INTO ledger VALUES('test');
                CREATE TABLE stall_animal(version INTEGER, updated TEXT, deleted_at TEXT);
                INSERT INTO stall_animal VALUES(1,'first',NULL);
            """)
            folder = directory / 'sicherung' / 'Tierkartei'
            drive = directory / 'remote'
            (drive / 'Tierkartei').mkdir(parents=True)

            def run():
                backup['backup_animals'](directory, ['rclone'], str(drive))

            def transfer(args, check):
                shutil.copyfile(*args[-2:])

            with patch('subprocess.run', side_effect=OSError('offline')):
                with self.assertRaises(OSError):
                    run()
            first = folder / json.loads((folder / 'lokal.json').read_text())['file']
            self.assertTrue(first.exists())
            self.assertFalse((folder / 'drive.json').exists())
            with patch('subprocess.run', side_effect=transfer) as copy:
                run()
                run()
                self.assertEqual(copy.call_count, 2)
                self.assertEqual(first.read_bytes(), (drive / 'Tierkartei' / first.name).read_bytes())
            source.execute("UPDATE stall_animal SET version=2,deleted_at='now'")
            source.commit()
            with patch('subprocess.run', side_effect=lambda args,check: Path(args[-1]).write_bytes(b'wrong')):
                with self.assertRaises(RuntimeError):
                    run()
            self.assertEqual(json.loads((folder / 'drive.json').read_text())['versions'], 1)
            with patch('subprocess.run', side_effect=transfer):
                run()
                self.assertEqual(json.loads((folder / 'drive.json').read_text())['versions'], 2)
                for version in range(3,13):
                    source.execute('UPDATE stall_animal SET version=?', (version,))
                    source.commit()
                    run()
            self.assertEqual(len(list(folder.glob('*.sqlite'))),10)
            latest = folder / json.loads((folder / 'lokal.json').read_text())['file']
            with sqlite3.connect(latest) as saved:
                self.assertEqual(saved.execute('SELECT version,deleted_at FROM stall_animal').fetchone(),(12,'now'))
