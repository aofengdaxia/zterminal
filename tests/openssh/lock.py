"""Runs under xvfb-run as the temporary desktop user inside the test client."""
import ctypes as c
import os
import subprocess
import sys
import time

assert os.getuid() == 12002 and os.environ.get("DISPLAY", "").startswith(":")
x = c.CDLL("libX11.so.6")
x.XOpenDisplay.restype = c.c_void_p
x.XDefaultRootWindow.argtypes = [c.c_void_p]
x.XDefaultRootWindow.restype = c.c_ulong
x.XGrabKeyboard.argtypes = [c.c_void_p, c.c_ulong, c.c_int, c.c_int, c.c_int, c.c_ulong]
x.XUngrabKeyboard.argtypes = [c.c_void_p, c.c_ulong]
x.XSync.argtypes = [c.c_void_p, c.c_int]
display = x.XOpenDisplay(None)
assert display
root = x.XDefaultRootWindow(display)


def locked():
    # AlreadyGrabbed means another X client (i3lock) holds the keyboard.
    status = x.XGrabKeyboard(display, root, 0, 1, 1, 0)
    if status == 0:
        x.XUngrabKeyboard(display, 0)
        x.XSync(display, 0)
        return False
    assert status == 1
    return True


assert not locked()
locker = subprocess.Popen(["i3lock", "--nofork"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
try:
    for _ in range(80):
        time.sleep(0.1)
        assert locker.poll() is None
        if locked():
            break
    assert locked()
    print("locked", flush=True)
    assert sys.stdin.readline().strip() == "verify"
    assert locker.poll() is None and locked()
    print("still locked", flush=True)
finally:
    locker.terminate()
    locker.wait(timeout=5)
