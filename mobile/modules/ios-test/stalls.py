"""Says where an app is while the system's keyboard waits for it: python3 stalls.py <simulator> <folder>

The keyboard says when it has a letter, and when it puts it in a field. Between the two the main thread of
the app works, for some milliseconds. When that takes longer than a person would forgive, what every thread
of the app does is written down. Before that the app is not touched: looking at it all the time changes it.
"""

import os
import re
import subprocess
import sys
import threading

PATIENCE = 1.5
MOST = 6

phone, folder = sys.argv[1:3]
asked = 'process IN {"Muu", "Host"} AND subsystem == "com.apple.UIKit" AND category == "KeyboardUI"'
log = subprocess.Popen(
    ["xcrun", "simctl", "spawn", phone, "log", "stream", "--level", "default", "--style", "compact", "--predicate", asked],
    stdout=subprocess.PIPE,
    text=True,
    errors="replace",
)
waiting = {}
letters = {}
taken = 0


def look(pid, since):
    global taken
    if taken >= MOST:
        return
    taken += 1
    print(f"process {pid} has had a letter since {since} and did not put it in", flush=True)
    for part in ("a", "b"):
        subprocess.run(
            ["sample", pid, "1", "10", "-mayDie", "-file", os.path.join(folder, f"stall-{taken}{part}.txt")],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )


for line in log.stdout:
    who = re.search(r"(?:Muu|Host)\[(\d+)", line)
    if who is None:
        continue
    pid = who[1]
    if "Keyboard adds a string" in line:
        waiting[pid] = threading.Timer(PATIENCE, look, (pid, line[:23]))
        waiting[pid].daemon = True
        waiting[pid].start()
        letters[pid] = letters.get(pid, 0) + 1
        if letters[pid] == 1:
            # Without these lines nobody was listening, and no stall is not a good sign.
            print(f"process {pid} is writing, since {line[:23]}", flush=True)
    elif "Keyboard inserts text" in line and pid in waiting:
        waiting.pop(pid).cancel()
