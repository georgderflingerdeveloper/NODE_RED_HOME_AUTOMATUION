"""Manage manual and automatic restarts of Georg's local HmIP access point."""
import fcntl
from functools import cache
import json
import math
import os
import runpy
import socket
import sys
import time
from pathlib import Path

HOME = Path('/home/georgshomepc')
STATE = HOME / '.node-red-instances/1880/homematic-ip'
COOLDOWN = 3600


def read_state(directory):
    try:
        state = json.loads((directory / 'hap-restart-control.json').read_text())
    except FileNotFoundError:
        return {'enabled': True, 'last': None}
    if not isinstance(state.get('enabled'), bool):
        raise ValueError('invalid restart setting')
    return state


def write_atomic(path, text):
    pending = path.with_suffix('.tmp')
    with pending.open('w') as stream:
        stream.write(text)
        stream.flush()
        os.fsync(stream.fileno())
    pending.replace(path)


def last_command(directory):
    try:
        stamp = float((directory / 'hap-reboot-attempt').read_text())
    except FileNotFoundError:
        return 0
    if not math.isfinite(stamp) or stamp <= 0:
        raise ValueError('invalid command time')
    return stamp


def snapshot(directory, state, notice=''):
    stamp = last_command(directory)
    return {**state, 'commandAt': int(stamp * 1000),
            'retryAt': int((stamp + COOLDOWN) * 1000) if stamp else 0,
            'notice': notice, 'observedAt': time.time_ns() // 1_000_000}


def restart(directory, request):
    try:
        code, data = request(b'n')
        if code != 1 or len(data) < 12 or socket.inet_ntoa(data[4:8]) != '192.168.0.149':
            return 'preflight', 'Gateway am Access Point konnte nicht bestätigt werden.'
    except OSError:
        return 'preflight', 'Access Point antwortet im Hausnetz nicht. Verkabelung prüfen.'
    # Reserve before transmission. A lost acknowledgement must still enforce the cooldown.
    write_atomic(directory / 'hap-reboot-attempt', str(time.time()))
    try:
        code, _ = request(b'R')
        if code in (1, 2):
            return 'confirmed', 'Access Point hat den Neustart bestätigt.'
    except OSError:
        pass
    return 'unconfirmed', 'Neustart angefordert. Die Bestätigung des Access Points fehlt.'


def control(action, directory, request):
    if action == 'status':
        return snapshot(directory, read_state(directory))
    with (directory / 'hap-reboot.lock').open('a') as lock:
        try:
            flags = fcntl.LOCK_EX if action in ('enable', 'disable') else fcntl.LOCK_EX | fcntl.LOCK_NB
            fcntl.flock(lock, flags)
        except BlockingIOError:
            return snapshot(directory, read_state(directory), 'Eine Bedienaktion läuft bereits.')
        state = read_state(directory)
        if action in ('enable', 'disable'):
            state['enabled'] = action == 'enable'
        elif action in ('manual', 'auto'):
            if action == 'auto' and not state['enabled']:
                return snapshot(directory, state)
            stamp = last_command(directory)
            if stamp and time.time() < stamp + COOLDOWN:
                return snapshot(directory, state, 'Die einstündige Neustartsperre ist aktiv.')
            code, message = restart(directory, request)
            state['last'] = {'at': int(time.time() * 1000), 'source': action,
                             'code': code, 'message': message}
        else:
            raise ValueError('unknown action')
        write_atomic(directory / 'hap-restart-control.json', json.dumps(state))
        result = snapshot(directory, state)
        if action in ('manual', 'auto'):
            result['attempted'] = True
        return result


@cache
def local_client():
    os.environ.pop('HAP_TARGET_IP', None)
    return runpy.run_path(str(HOME / 'netzdiagnose/hap-client.py'))['request']


if __name__ == '__main__':
    os.umask(0o077)
    # Keep the existing standalone command available; the flow supplies a fixed action.
    action = sys.argv[1] if len(sys.argv) == 2 else 'manual' if len(sys.argv) == 1 else ''
    try:
        result = control(action, STATE, lambda op: local_client()(op))
        if len(sys.argv) == 1:
            print(result['notice'] or result['last']['message'])
            sys.exit(0 if result['notice'] or result['last']['code'] == 'confirmed' else 1)
        if result.get('attempted'):
            print(result['last']['message'], file=sys.stderr)
        print(json.dumps(result))
    except Exception:
        sys.exit('HAP-Neustartsteuerung konnte den Auftrag nicht abschließen.')
