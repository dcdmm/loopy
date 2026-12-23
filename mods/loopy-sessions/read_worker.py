"""A temporary WSL reader bound to one view. Only one local client, no writes."""
import json
import os
import signal
import socket
import subprocess
import sys

IDLE = 40
LIMIT = 8 * 1024 * 1024


def worktree(script, timeout=25):
    # The program and cwd are fixed by the mod at launch, never supplied by
    # the socket. A selection within an existing list can skip the list.
    root = os.getcwd()

    def read(args):
        if not isinstance(args, list) or len(args) not in (2, 3):
            raise ValueError
        side, path = args[:2]
        if len(args) == 3 and (not side or args[2] != "patch"):
            raise ValueError
        if (side not in ("", "staged", "unstaged") or not isinstance(path, str)
                or bool(side) != bool(path) or path.startswith("/") or ".." in path.split("/")
                or "\0" in path or os.getcwd() != root or not os.path.samefile(".", root)):
            raise ValueError
        with subprocess.Popen(["/bin/sh", "-c", script, "work-diff", *args], start_new_session=True,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as child:
            # Bound both the pipe read and the shell's wait for Git. A stalled
            # filter must not outlive the host's timeout or the reader.
            def expired(*_):
                raise TimeoutError

            previous = signal.signal(signal.SIGALRM, expired)
            try:
                signal.setitimer(signal.ITIMER_REAL, timeout)
                data = child.stdout.read(LIMIT + 1)
                if len(data) > LIMIT:
                    raise ValueError
                code = child.wait()
            except (OSError, ValueError):
                if child.returncode is None:
                    os.killpg(child.pid, signal.SIGKILL)
                raise
            finally:
                signal.setitimer(signal.ITIMER_REAL, 0)
                signal.signal(signal.SIGALRM, previous)
            if code:
                raise ValueError
        return data.decode("utf-8", "replace")

    return read


def timeline(thread, cwd):
    # Load only the installed sibling reader. Every query opens its existing
    # read-only databases and checks the thread, project and turn again.
    import importlib.util
    from pathlib import Path
    import sqlite3

    path = Path(__file__).resolve().parents[1] / "loopy-timeline" / "codex.py"
    spec = importlib.util.spec_from_file_location("loopy_codex", path)
    codex = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(codex)
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")

    def read(ids):
        if not isinstance(ids, list) or len(ids) not in (1, 2) or not all(isinstance(i, str) for i in ids):
            raise ValueError
        try:
            return codex.request(home, thread, cwd, "work-page" if len(ids) == 1 else "work", *ids)
        except (sqlite3.Error, KeyError, OverflowError, AttributeError):
            return None

    return read


def serve(listener, address, read, idle=IDLE):
    listener.settimeout(5)
    client, _ = listener.accept()
    listener.close()
    with client, client.makefile("rb") as stream:
        client.settimeout(2)
        client.sendall((address["hello"] + "\n").encode())
        if stream.readline(128) != (address["key"] + "\n").encode():
            return
        client.settimeout(idle)
        while True:
            line = stream.readline(96 * 1024)
            if not line.endswith(b"\n"):
                return
            result = read(json.loads(line))
            reply = json.dumps(result, ensure_ascii=True, separators=(",", ":")).encode("ascii")
            if len(reply) > LIMIT:
                return
            client.sendall(reply + b"\n")


def main(mode, *args):
    if mode == "work" and len(args) == 2:
        read = worktree(args[0])
    elif mode == "timeline" and len(args) == 3:
        read = timeline(*args[:2])
    else:
        return
    result = read(json.loads(args[-1]))
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        endpoint = dict(port=listener.getsockname()[1], hello=os.urandom(32).hex(), key=os.urandom(32).hex())
        reply = json.dumps([endpoint, result], ensure_ascii=True, separators=(",", ":"))
        if len(reply) > LIMIT:
            return
        # WSL only. Let exec return the first result without waiting for
        # Windows localhost forwarding. Do not retain the host's stdio pipes.
        if os.fork():
            print(reply)
            return
        os.setsid()
        with open(os.devnull, "rb+") as null:
            for fd in (0, 1, 2):
                os.dup2(null.fileno(), fd)
        del args, result, reply
        serve(listener, endpoint, read)


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (OSError, ValueError, TypeError, RecursionError):
        # Broken connections and invalid frames end the reader. The view
        # falls back to the same read through Herdr's ordinary exec.
        pass
