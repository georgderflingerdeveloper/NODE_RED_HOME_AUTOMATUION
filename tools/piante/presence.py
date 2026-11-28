#!/usr/bin/python3
"""Read completed USB interrupt reports without claiming HomeControl's InterfaceKit."""
import datetime
import json
import select
import socket
import subprocess
import uuid
from pathlib import Path


def device_address():
    for device in Path('/sys/bus/usb/devices').glob('*'):
        try:
            ids = [(device / key).read_text().strip() for key in ('idVendor', 'idProduct', 'serial')]
            if ids == ['06c2', '0044', '311893']:
                return int((device / 'busnum').read_text()), int((device / 'devnum').read_text())
        except OSError:
            continue
    raise RuntimeError('InterfaceKit 311893 fehlt')


def packet(session, number):
    timestamp = datetime.datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'
    return json.dumps(dict(v=1, detector='DetectorPiAnte', kind='motion', state='Active',
                           ts=timestamp, boot=session, seq=number)).encode('ascii')


def monitor():
    address = device_address()
    endpoint = 'Ii:%d:%03d:1' % address
    stream = '/sys/kernel/debug/usb/usbmon/%du' % address[0]
    session = uuid.uuid4().hex
    number = 0
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender:
        sender.bind(('192.168.0.125', 0))
        reader = subprocess.Popen(['/usr/local/lib/georg-piante-filter', endpoint, stream],
                                  stdout=subprocess.PIPE, bufsize=0)
        try:
            while True:
                ready = select.select([reader.stdout], [], [], 5)[0]
                if device_address() != address:
                    raise RuntimeError('USB-Adresse geändert')
                if ready:
                    if reader.stdout.readline() != b'motion\n':
                        raise RuntimeError('USB-Leser beendet')
                    number += 1
                    sender.sendto(packet(session, number), ('192.168.0.149', 10001))
        finally:
            if reader.poll() is None:
                reader.terminate()
            reader.wait()


if __name__ == '__main__':
    monitor()
