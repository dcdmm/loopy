"""One short-lived, read-only list connection for a local Sessions panel."""
import json
import os
from pathlib import Path
import socket
import sys

# A request is limited to 24,000 UTF-16 units by the view. Match exec's
# response ceiling and allow the reader to sleep between 30 s refreshes.
IDLE = 40
MAX_REQUEST = 96 * 1024
MAX_REPLY = 8 * 1024 * 1024


def start():
    # Herdr's exec returns stdout only when its command exits. Hand back a
    # one-use endpoint through that pipe, never through argv or a shared file.
    import subprocess
    args = [sys.executable, "-I", "-B", "-S", "-X", "utf8", __file__]
    child = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, start_new_session=True,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    with child.stdout as pipe:
        return json.loads(pipe.readline(512))


def serve(listener, home, address, idle=IDLE):
    # Both ends verify a fresh random value before exchanging private data.
    # Only one client can use this endpoint. Stop listening as soon as it arrives.
    listener.settimeout(5)
    conn, _ = listener.accept()
    listener.close()
    with conn, conn.makefile("rb") as reader:
        conn.settimeout(2)
        conn.sendall((address["hello"] + "\n").encode())
        if reader.readline(128) != (address["key"] + "\n").encode():
            return
        import sessions

        cache = sessions.json_store.SearchCache()
        index = sessions.ListIndex()
        conn.settimeout(idle)
        while True:
            raw = reader.readline(MAX_REQUEST + 1)
            if len(raw) > MAX_REQUEST or not raw.endswith(b"\n"):
                return
            req = json.loads(raw)
            if not isinstance(req, dict) or req.get("op") != "list":
                return
            # Never dispatch resume, preview, or terminal identity checks here.
            result = sessions.scan(req, home, cache=cache, index=index)
            data = json.dumps(result, ensure_ascii=True, separators=(",", ":")).encode("ascii")
            if len(data) > MAX_REPLY:
                return
            conn.sendall(data + b"\n")


if __name__ == "__main__":
    sys.path.append(os.path.dirname(os.path.abspath(__file__)))
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as server:
            server.bind(("127.0.0.1", 0))
            server.listen(1)
            endpoint = dict(port=server.getsockname()[1], hello=os.urandom(32).hex(), key=os.urandom(32).hex())
            print(json.dumps(endpoint), flush=True)
            sys.stdout.close()
            serve(server, Path.home(), endpoint)
    except (OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError):
        # A lost client or invalid frame ends the worker. The view can retry
        # any list request using the ordinary isolated reader.
        pass
