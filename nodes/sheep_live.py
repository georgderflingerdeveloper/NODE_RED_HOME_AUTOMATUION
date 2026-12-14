"""Forward changing frames from the isolated Reolink video surface, never the desktop."""
import base64
import ctypes as c
from io import BytesIO
import os
from pathlib import Path
import re
import subprocess
import sys
import time

from PIL import Image


class XImage(c.Structure):
    _fields_ = [('width', c.c_int), ('height', c.c_int), ('xoffset', c.c_int),
                ('format', c.c_int), ('data', c.c_void_p), ('byte_order', c.c_int),
                ('bitmap_unit', c.c_int), ('bitmap_bit_order', c.c_int), ('bitmap_pad', c.c_int),
                ('depth', c.c_int), ('bytes_per_line', c.c_int), ('bits_per_pixel', c.c_int)]


def video_window(tree, x, y, width, height):
    # Wine presents the native video as an unnamed child at the player's exact
    # coordinates. Refuse ambiguous layouts and all top-level windows.
    geometry = f'{width}x{height}+{x}+{y}'
    pattern = rf'^ {{8}}(0x[0-9a-f]+) \(has no name\): \(\)\s+{re.escape(geometry)}\s+\+{x}\+{y}\s*$'
    matches = re.findall(pattern, tree, re.MULTILINE)
    if len(matches) != 1:
        raise ValueError('Videofenster nicht eindeutig')
    return int(matches[0], 16)


def forward(x, y, width, height):
    os.environ.update(DISPLAY=':77', LC_ALL='C',
                      XAUTHORITY=str(Path(os.environ['XDG_RUNTIME_DIR'])/'stall-reolink-display/Xauthority'))
    tree = subprocess.check_output(['xwininfo', '-root', '-tree'], text=True, timeout=3)
    window = video_window(tree, x, y, width, height)
    x11 = c.CDLL('libX11.so.6')
    composite = c.CDLL('libXcomposite.so.1')
    x11.XOpenDisplay.restype = c.c_void_p
    x11.XGetImage.restype = c.POINTER(XImage)
    composite.XCompositeNameWindowPixmap.restype = c.c_ulong
    display = c.c_void_p(x11.XOpenDisplay(None))
    if not display:
        return
    try:
        # A private pixmap excludes other windows even when they cover the video.
        composite.XCompositeRedirectWindow(display, window, 0)
        pixmap = composite.XCompositeNameWindowPixmap(display, window)
        previous = None
        while True:
            start = time.monotonic()
            ptr = x11.XGetImage(display, pixmap, 0, 0, width, height, c.c_ulong(-1), 2)
            if not ptr:
                return
            try:
                raw = ptr.contents
                if (raw.depth, raw.bits_per_pixel, raw.byte_order, raw.bytes_per_line) != (24, 32, 0, width*4):
                    return
                pixels = c.string_at(raw.data, raw.bytes_per_line * height)
            finally:
                x11.XDestroyImage(ptr)
            if pixels != previous:
                im = Image.frombytes('RGB', (width, height), pixels, 'raw', 'BGRX')
                im.thumbnail((640, 380), Image.Resampling.BILINEAR)
                lo, hi = im.convert('L').getextrema()
                if previous is not None and hi-lo > 24:
                    buf = BytesIO()
                    im.save(buf, 'JPEG', quality=76)
                    sys.stdout.buffer.write(base64.b64encode(buf.getvalue())+b'\n')
                    sys.stdout.buffer.flush()
                previous = pixels
            time.sleep(max(0, .125-(time.monotonic()-start)))
    finally:
        x11.XCloseDisplay(display)


if __name__ == '__main__':
    forward(*map(int, sys.argv[1:]))
