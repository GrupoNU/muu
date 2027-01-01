"""Says where an app is while the keyboard waits for it: python3 stalls.py <folder>

The test says here when it types a letter and when the app is done with it (`write`, in App/Muu.swift). When
that takes longer than a person would forgive, what every thread of the app does is written down. Before
that the app is not touched: looking at it all the time changes what happens.
"""

import http.server
import os
import subprocess
import sys
import threading
import time

PORT = 8098
PATIENCE = 2.5
MOST = 6

folder = sys.argv[1]
letters = 0
taken = 0
waiting = None


def look(app, since):
    global taken
    if taken >= MOST:
        return
    taken += 1
    name = os.path.join(folder, f"stall-{taken}")
    print(f"{time.strftime('%H:%M:%S')} {app} has had a letter for {time.monotonic() - since:.1f} s", flush=True)
    pid = subprocess.run(["pgrep", "-n", "-x", app], capture_output=True, text=True, check=False).stdout.strip()
    print(subprocess.run(["ps", "-o", "pid,stat,%cpu,time", "-p", pid], capture_output=True, text=True, check=False).stdout, subprocess.run(["uptime"], capture_output=True, text=True, check=False).stdout, flush=True)
    for part, command in [
        ("a", ["sudo", "sample", pid, "1", "10", "-mayDie", "-file", f"{name}a.txt"]),
        ("b", ["sudo", "spindump", pid, "1", "10", "-file", f"{name}b.txt"]),
    ]:
        done = subprocess.run(command, capture_output=True, text=True, check=False)
        print(part, done.returncode, done.stderr[-300:], flush=True)
    subprocess.run(["sudo", "chmod", "-R", "a+r", folder], check=False)


class Heard(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        global letters, waiting
        now = time.monotonic()
        if waiting is not None:
            timer, since = waiting
            timer.cancel()
            waiting = None
            if now - since > PATIENCE:
                print(f"{time.strftime('%H:%M:%S')} it took {now - since:.1f} s", flush=True)
        if self.path.startswith("/letter/"):
            letters += 1
            if letters % 50 == 1:
                print(f"{time.strftime('%H:%M:%S')} {letters} letters", flush=True)
            timer = threading.Timer(PATIENCE, look, (self.path.rsplit("/", 1)[1], now))
            timer.daemon = True
            waiting = (timer, now)
            timer.start()
        self.send_response(204)
        self.end_headers()

    def log_message(self, *_):
        pass


http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Heard).serve_forever()
