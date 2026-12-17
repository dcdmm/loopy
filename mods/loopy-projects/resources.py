"""Single Linux/WSL sample of only the terminal process trees, using procfs."""
import json
import os
import sys
import time
from pathlib import Path


def stat(pid):
    fields = (Path("/proc") / str(pid) / "stat").read_bytes().rsplit(b") ", 1)[1].split()
    # Fields 14–15 are CPU ticks, 22 is start time, 24 is resident pages.
    return int(fields[11]) + int(fields[12]), int(fields[19]), int(fields[21])


def processes(roots):
    result = {}
    todo = set(roots)
    while todo:
        pid = todo.pop()
        if pid <= 1 or pid in result or pid == os.getpid():
            continue
        try:
            result[pid] = stat(pid)
            for thread in (Path("/proc") / str(pid) / "task").iterdir():
                try:
                    todo.update(map(int, (thread / "children").read_bytes().split()))
                except OSError:
                    pass
        except (OSError, IndexError, ValueError):
            continue  # A process may exit during enumeration.
    return result


def listeners(pids):
    sockets = set()
    readable = False
    for pid in pids:
        try:
            for fd in (Path("/proc") / str(pid) / "fd").iterdir():
                try:
                    link = os.readlink(fd)
                    if link.startswith("socket:["):
                        sockets.add(link[8:-1])
                except OSError:
                    continue
            readable = True
        except OSError:
            continue
    if not readable:
        return None
    ports = set()
    if sockets:
        for name in ("tcp", "tcp6"):
            try:
                with (Path("/proc/net") / name).open() as stream:
                    next(stream, None)
                    for line in stream:
                        fields = line.split()
                        if len(fields) > 9 and fields[3] == "0A" and fields[9] in sockets:
                            ports.add(int(fields[1].split(":")[1], 16))
            except FileNotFoundError:
                continue
            except OSError:
                return None
    return sorted(ports)


def snapshot(roots):
    start = processes(roots)
    if not start:
        return None
    then = time.monotonic()
    ports = listeners(start)
    time.sleep(max(0, 0.16 - (time.monotonic() - then)))
    ticks = pages = count = 0
    for pid, (previous, born, _) in start.items():
        try:
            current, stamp, resident = stat(pid)
        except (OSError, IndexError, ValueError):
            continue
        if stamp == born:
            count += 1
            ticks += current - previous
            pages += resident
    if not count:
        return None
    elapsed = time.monotonic() - then
    cpu = 100 * ticks / os.sysconf("SC_CLK_TCK") / elapsed / (os.cpu_count() or 1)
    return dict(cpu=round(cpu, 1), memory=pages * os.sysconf("SC_PAGE_SIZE"), ports=ports)


if __name__ == "__main__":
    print(json.dumps(snapshot(map(int, sys.argv[1:]))))
