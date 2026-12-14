"""One bounded Home-PC WLAN visit for a Reolink snapshot."""
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import signal
import socket
import subprocess
import uuid
import time

from requests.adapters import HTTPAdapter
from urllib3.connection import HTTPConnection

INTERFACE = 'wlp2s0'
CAMERA_PROFILE = 'Reolink-Stall'
HOME_PROFILE = 'STARLINK'


class WifiError(Exception):
    pass


class CameraWifiAdapter(HTTPAdapter):
    def init_poolmanager(self, connections, maxsize, block=False, **kwargs):
        # The Reolink profile uses a separate routing table selected by outgoing device.
        kwargs['socket_options'] = [*HTTPConnection.default_socket_options,
                                    (socket.SOL_SOCKET, socket.SO_BINDTODEVICE, INTERFACE.encode()+b'\0')]
        super().init_poolmanager(connections, maxsize, block, **kwargs)


def command(*args, timeout=5):
    return subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)


def stall_visible():
    profile=command('nmcli','-g','802-11-wireless.ssid','connection','show',CAMERA_PROFILE)
    if profile.returncode or not profile.stdout.strip():
        return False
    for attempt in range(2):
        try:
            result=command('nmcli','-t','-f','SSID','device','wifi','list','ifname',INTERFACE,'--rescan','yes',timeout=18)
            if result.returncode==0 and profile.stdout.strip() in result.stdout.splitlines():
                return True
        except subprocess.TimeoutExpired:
            pass
        if attempt==0:
            time.sleep(5)
    return False


def active_profile():
    result = command('nmcli', '-g', 'GENERAL.CONNECTION', 'device', 'show', INTERFACE)
    return result.stdout.decode().strip() if result.returncode == 0 else None


def activate(profile, seconds):
    return command('nmcli', '--wait', str(seconds), 'connection', 'up', 'id', profile,
                   'ifname', INTERFACE, timeout=seconds+3).returncode == 0


def expired(signum, frame):
    raise WifiError('Zeitlimit im Stall-WLAN erreicht.')


def return_home(guard):
    try:
        if activate(HOME_PROFILE, 8) and active_profile() == HOME_PROFILE:
            command('systemctl', '--user', 'stop', guard+'.timer')
    except (OSError, subprocess.TimeoutExpired):
        # The independent timer owns recovery now. Keep any JPEG already received.
        pass


@contextmanager
def visit():
    # Keep concurrent Node-RED workers from replacing each other's WLAN connection.
    with (Path(os.environ['XDG_RUNTIME_DIR'])/'georg-stallkamera-wlan.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise WifiError('Ein anderer Stallabruf verwendet das WLAN.') from None
        if active_profile() != HOME_PROFILE:
            raise WifiError('WLAN-Wechsel wartet auf die bestehende Starlink-Verbindung.')
        key = command('nmcli', '--show-secrets', '-g', '802-11-wireless-security.psk',
                      'connection', 'show', 'id', CAMERA_PROFILE)
        if key.returncode or not key.stdout.strip() or key.stdout.strip() == b'--':
            raise WifiError('WLAN-Zugang für Reolink-Stall fehlt.')
        del key
        # This timer belongs to the user manager and survives Node-RED stopping mid-visit.
        guard = 'georg-stall-rueckkehr-'+uuid.uuid4().hex
        result = command('systemd-run', '--user', '--collect', '--unit='+guard, '--on-active=200s',
                         '--timer-property=AccuracySec=1s', '/usr/bin/nmcli', '--wait', '28',
                         'connection', 'up', 'id', HOME_PROFILE, 'ifname', INTERFACE)
        if result.returncode:
            raise WifiError('Rückkehr-Timer konnte nicht starten.')
        previous = signal.signal(signal.SIGALRM, expired)
        try:
            signal.setitimer(signal.ITIMER_REAL, 180)
            for attempt in range(2):
                if activate(CAMERA_PROFILE, 75) and active_profile() == CAMERA_PROFILE:
                    break
                if attempt == 0:
                    time.sleep(2)
            else:
                raise WifiError('Zwei Anmeldeversuche im Stall-WLAN fehlgeschlagen.')
            yield
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, previous)
            # If activation or verification fails, the independent timer must still fire.
            return_home(guard)
