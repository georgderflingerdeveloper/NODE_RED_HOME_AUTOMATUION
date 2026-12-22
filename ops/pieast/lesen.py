# -*- coding: utf-8 -*-
"""Läuft über SSH im Speicher von PIEAST unter Python 2.7."""
from __future__ import print_function
import errno
import json
import os
import re
import socket
import stat
import subprocess
import sys
import time

SOURCES = (
    ('Licht', '/home/pi/ha/ramdisk/lightlog.txt', '.vor-neustart'),
    ('Kernel', '/var/log/kern.log', '.1'),
    ('System', '/var/log/syslog', '.1'),
)
SERVICE = re.compile(r'^.{15} pieast (?:watchdog|wd_keepalive|pieast-light-watch|shutdown|init|rsyslogd|ntpd)(?:\[\d+\])?: ')
SENSITIVE = re.compile(r'passw|kennwort|secret|token|authorization|credential|private.key|api.key|://[^/\s]+@|kernel command line|sudo:|sshd\[', re.I)


def selected(source, raw):
    line = raw.decode('utf-8', 'replace').strip()
    if not line or SENSITIVE.search(line):
        return None
    if source == 'System' and not SERVICE.match(line):
        return None
    if source == 'Kernel' and ' pieast kernel: ' not in line:
        return None
    return line[:2048]


def read_first(path):
    with open(path) as handle:
        return handle.readline().strip()


def emit(data):
    print(json.dumps(data, ensure_ascii=True))
    sys.stdout.flush()


def read_changes(source, path, positions, send):
    try:
        info = os.lstat(path)
    except OSError as error:
        if error.errno == errno.ENOENT:
            return None
        raise
    if not stat.S_ISREG(info.st_mode):
        return None
    # Bei einer Umbenennung bleibt die Position an derselben Datei.
    key = '%s-%d-%d' % (source, info.st_dev, info.st_ino)
    offset = positions.get(key, 0)
    if info.st_size == offset:
        return key
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as handle:
        current = os.fstat(handle.fileno())
        if (info.st_ino, info.st_dev) != (current.st_ino, current.st_dev):
            return None
        if offset > current.st_size:
            offset = 0
        handle.seek(offset)
        while offset < current.st_size:
            lines = []
            start = offset
            for unused in range(128):
                raw = handle.readline()
                # Einen noch offenen Eintrag erst nach dem Zeilenende sichern.
                if not raw.endswith(b'\n'):
                    break
                offset += len(raw)
                line = selected(source, raw)
                if line:
                    lines.append(line)
            if start == offset:
                break
            positions[key] = offset
            send({'source': source, 'key': key, 'offset': offset, 'lines': lines})
    return key


def sample(positions, sources=SOURCES, send=emit):
    visible = set()
    for source, path, suffix in sources:
        for name in (path + suffix, path):
            key = read_changes(source, name, positions, send)
            if key:
                visible.add(key)
    for key in list(positions):
        if key not in visible:
            del positions[key]


def status():
    # Die Systemuhr kann nach einem Stromausfall nachgehen. Der Wächter
    # datiert jede USB-Probe mit der Betriebszeit desselben Starts.
    try:
        watch = json.loads(read_first('/run/pieast-light/status.json'))
    except (IOError, ValueError):
        watch = None
    return {'watch': watch, 'uptime': float(read_first('/proc/uptime').split()[0]),
            'load': read_first('/proc/loadavg').split()[0],
            'clock': time.strftime('%Y-%m-%dT%H:%M:%S%z')}


def main(previous):
    if socket.gethostname() != 'pieast':
        raise RuntimeError('Falscher Rechner')
    boot = read_first('/proc/sys/kernel/random/boot_id')
    positions = previous.get('positions', {}) if previous.get('boot') == boot else {}
    first = status()
    first['boot'] = boot
    try:
        reset = subprocess.check_output(['/usr/bin/vcgencmd', 'get_rsts']).decode('ascii').strip()
        if re.match(r'^get_rsts=[0-9a-fA-F]+$', reset):
            first['reset'] = reset
    except (OSError, subprocess.CalledProcessError):
        pass
    emit(first)
    # Der vorhandene SSH-Helfer beendet seine Sitzung nach 30 Minuten.
    for second in range(1620):
        sample(positions)
        if second and second % 15 == 0:
            emit(status())
        time.sleep(1)


if __name__ == '__main__':
    main(json.loads(sys.argv[1]))
