"""Protokolle von PIEAST fortlaufend am Home-PC sichern."""
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import shlex
import subprocess
import sys
import time
from datetime import datetime, timedelta
from uuid import UUID

DIRECTORY = Path.home() / 'Protokolle/PIEAST'
NODE = Path.home() / '.local/bin/node'
REMOTE = Path.home() / 'Homeautomation-Recovery/remote.cjs'
READER = Path(__file__).with_name('lesen.py')


REASONS = {
    'silent': 'Kein Wechsel an DO15 auf Karte 1.',
    'absent': 'Die Lichtanwendung fehlt.',
    'blocked': 'Die Lichtanwendung hängt.',
    'exit': 'Die Lichtanwendung beendet sich beim Start.',
    'start': 'Die Lichtanwendung lässt sich nicht starten.',
    'missing': 'Karte 1 fehlt am USB-Anschluss.',
}


def watch_status(data):
    sample = data.get('watch')
    uptime = data['uptime']
    if not isinstance(sample, dict):
        sample = {}
    code = sample.get('code')
    reason = REASONS.get(sample.get('reason'), '')
    attempts = sample.get('attempts', 0)
    checked = sample.get('checked')
    age = uptime - checked if isinstance(checked, (int, float)) else uptime
    if not isinstance(attempts, int) or not 0 <= attempts <= 2:
        attempts = 0
    if not code and uptime < 170:
        code = 'boot'
    if code == 'reboot' and age > 90:
        code = 'manual'
    if code != 'manual' and not 0 <= age <= 170:
        code = 'unknown'
    messages = {
        'ok': 'DO15 auf Karte 1 wechselt.',
        'boot': 'PIEAST ist gestartet. Erste Prüfung von Karte 1 steht aus.',
        'retry': f'{reason} Lichtstart {attempts} von 2 läuft.',
        'reboot': f'{reason} Nach zwei Startversuchen startet PIEAST neu.',
        'manual': f'{reason} Zwei Startversuche ohne Erfolg. Automatik gesperrt. Bitte PIEAST manuell neu starten.',
        'missing': 'Karte 1 (345764) fehlt am USB-Anschluss. Bitte die Verbindung prüfen.',
        'duplicate': 'Mehrere Lichtprozesse. Bitte PIEAST manuell neu starten.',
        'unknown': 'Die Prüfung von Karte 1 fehlt oder ist veraltet. Bitte PIEAST prüfen.',
    }
    if code not in messages:
        code = 'unknown'
    return code, messages[code].strip(), attempts, age


class LightStatus:
    def __init__(self, directory):
        self.path = directory / 'Status.json'
        try:
            self.previous = json.loads(self.path.read_text())
        except (OSError, ValueError):
            self.previous = {}

    def record(self, data, boot, write):
        code, message, attempts, age = watch_status(data)
        now = datetime.now().astimezone()
        last_ok = self.previous.get('lastOk')
        if code == 'ok':
            last_ok = (now - timedelta(seconds=age)).isoformat(timespec='seconds')
        state = dict(code=code, message=message, attempts=attempts, lastOk=last_ok,
                     received=now.isoformat(timespec='seconds'), boot=boot)
        if self.previous.get('message') != message or self.previous.get('boot') != boot:
            write('Lichtwache', message)
            if code != 'ok' or self.previous:
                print(f'PIEAST · {message}', file=sys.stderr, flush=True)
        temp = self.path.with_suffix('.tmp')
        temp.write_text(json.dumps(state, ensure_ascii=False, indent=2) + '\n')
        temp.replace(self.path)
        self.previous = state


class LogFile(RotatingFileHandler):
    def handleError(self, record):
        # Bei einem Schreibfehler darf die Leseposition nicht vorrücken.
        raise


class Archive:
    def __init__(self, directory, max_bytes=8 * 1024 * 1024, backups=7):
        self.light = LightStatus(directory)
        self.cursor = directory / '.position.json'
        self.state = json.loads(self.cursor.read_text()) if self.cursor.exists() else {}
        self.output = LogFile(directory / 'PIEAST.log', maxBytes=max_bytes,
                              backupCount=backups, encoding='utf-8')
        self.logger = logging.Logger('PIEAST')
        self.logger.addHandler(self.output)

    def write(self, source, message):
        now = datetime.now().astimezone().isoformat(timespec='seconds')
        clean = ''.join(c if c.isprintable() else ' ' for c in message)
        self.logger.info('%s %s [%s] %s', now, self.state.get('boot', '-')[:8], source, clean)

    def save_position(self):
        temp = self.cursor.with_suffix('.tmp')
        temp.write_text(json.dumps(self.state, separators=(',', ':')))
        temp.replace(self.cursor)

    def accept(self, data):
        if 'boot' in data:
            boot = str(UUID(data['boot']))
            previous = self.state.get('boot')
            if previous != boot:
                self.state = {'boot': boot, 'positions': {}}
                start = datetime.now().astimezone() - timedelta(seconds=data['uptime'])
                reason = 'Neustart erkannt' if previous else 'Erste Erfassung'
                self.write('Start', f"{reason}, Boot-ID {boot}, Start ca. {start.isoformat(timespec='seconds')}")
                self.save_position()
            self.write('SSH', 'Verbunden, ' + data.get('reset', 'Resetwert unbekannt'))
        if 'uptime' in data:
            if 'watch' in data:
                self.light.record(data, self.state['boot'], self.write)
            self.write('Status', f"PIEAST {data['clock']}, Laufzeit {data['uptime']:.2f} s, Last {data['load']}")
            return

        source = data['source']
        if source not in ('System', 'Kernel', 'Licht') or not data['key'].startswith(source + '-'):
            raise ValueError('Unbekannte Quelle')
        for line in data['lines']:
            self.write(source, line)
        # Die Ausgabe ist vor der nächsten Position am Home-PC angekommen.
        positions = self.state['positions']
        positions.pop(data['key'], None)
        positions[data['key']] = int(data['offset'])
        while len(positions) > 24:
            del positions[next(iter(positions))]
        self.save_position()


def receive(archive):
    state = shlex.quote(json.dumps(archive.state, separators=(',', ':')))
    command = 'exec timeout 1690s python -B -u - ' + state
    args = [NODE, REMOTE, '192.168.0.104', command, READER]
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as connection:
        try:
            for record in connection.stdout:
                archive.accept(json.loads(record))
        except Exception:
            connection.terminate()
            raise
        return connection.wait()


def main():
    os.umask(0o077)
    DIRECTORY.mkdir(parents=True, exist_ok=True, mode=0o700)
    archive = Archive(DIRECTORY)
    retry = 5
    while True:
        started = time.monotonic()
        result = receive(archive)
        elapsed = time.monotonic() - started
        if result == 0 and elapsed > 1500:
            archive.write('SSH', 'Regulärer Verbindungswechsel')
            retry = 5
            continue
        if elapsed > 60:
            retry = 5
        message = f'Verbindung unterbrochen (Status {result}), neuer Versuch in {retry} s'
        archive.write('SSH', message)
        print(message, file=sys.stderr, flush=True)
        time.sleep(retry)
        retry = min(60, retry * 2)


if __name__ == '__main__':
    main()
