"""One short-lived, read-only list connection for a local Sessions panel."""
import json
import os
import select
import socket
import sys

# A request is limited to 24,000 UTF-16 units by the view. Match exec's
# response ceiling and allow the reader to sleep between 30 s refreshes.
IDLE = 40
MAX_REQUEST = 96 * 1024
MAX_REPLY = 8 * 1024 * 1024


def start(request):
    # Herdr's exec returns stdout only when its command exits. Let the worker
    # build the first list so it already knows the visible rows' locations.
    # The request, reply and one-use endpoint travel through anonymous pipes.
    import subprocess
    args = [sys.executable, "-I", "-B", "-S", "-X", "utf8", __file__]
    child = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, start_new_session=True,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    with child.stdout as pipe:
        with child.stdin as query:
            query.write(json.dumps(request).encode("ascii"))
        return json.loads(pipe.readline(MAX_REPLY + 1))


def _line(conn, pending, limit):
    # Keep read-ahead visible to interrupted() when the request and its
    # cancellation arrived in the same TCP packet.
    start = 0
    while True:
        end = pending.find(b"\n", start)
        if end >= 0:
            line = pending[:end]
            del pending[:end + 1]
            return line
        start = len(pending)
        if start >= limit:
            return None
        chunk = conn.recv(min(8192, limit - start))
        if not chunk:
            return None
        pending.extend(chunk)


def serve(listener, home, address, idle=IDLE, *, index=None, cache=None):
    # Both ends verify a fresh random value before exchanging private data.
    # Only one client can use this endpoint. Stop listening as soon as it arrives.
    listener.settimeout(5)
    conn, _ = listener.accept()
    listener.close()
    with conn:
        pending = bytearray()
        conn.settimeout(2)
        conn.sendall((address["hello"] + "\n").encode())
        if _line(conn, pending, 128) != address["key"].encode():
            return
        import sessions

        def interrupted():
            if pending:
                return pending.startswith(b"\n")
            try:
                if select.select([conn], [], [], 0)[0]:
                    return conn.recv(1, socket.MSG_PEEK) in (b"", b"\n")
            except OSError:
                return True
            return False

        if cache is None:
            cache = sessions.json_store.SearchCache()
        if index is None:
            index = sessions.ListIndex()
        conn.settimeout(idle)
        while True:
            raw = _line(conn, pending, MAX_REQUEST)
            if raw is None:
                return
            if not raw:
                continue  # A cancellation never has a reply of its own.
            req = json.loads(raw)
            if not isinstance(req, dict):
                return
            if req.get("op") == "list":
                result = sessions.scan(req, home, cache=cache, index=index, interrupted=interrupted)
            elif req.get("op") in ("latest", "preview", "reference"):
                result = sessions.request(req, home, index=index)
            else:
                return  # No terminal checks, agent commands or launches.
            data = json.dumps(result, ensure_ascii=True, separators=(",", ":")).encode("ascii")
            if len(data) > MAX_REPLY:
                return
            conn.sendall(data + b"\n")


def main():
    from pathlib import Path
    import sessions
    # The launcher uses ASCII JSON, which can escape a UTF-16 unit as six bytes.
    request = json.loads(sys.stdin.buffer.read(MAX_REQUEST * 2))
    if not isinstance(request, dict) or request.get("op") != "list":
        return
    home = Path.home()
    cache = sessions.json_store.SearchCache()
    index = sessions.ListIndex()
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as server:
        server.bind(("127.0.0.1", 0))
        result = sessions.scan(request, home, cache=cache, index=index)
        if "error" in result or result.get("cancelled"):
            print(json.dumps(result))
            return
        server.listen(1)
        endpoint = dict(port=server.getsockname()[1], hello=os.urandom(32).hex(), key=os.urandom(32).hex())
        result["worker"] = endpoint
        print(json.dumps(result, ensure_ascii=True, separators=(",", ":")), flush=True)
        sys.stdout.close()
        del request, result
        serve(server, home, endpoint, index=index, cache=cache)


if __name__ == "__main__":
    sys.path.append(os.path.dirname(os.path.abspath(__file__)))
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError):
        # A lost client or invalid frame ends the worker. The view can retry
        # any list request using the ordinary isolated reader.
        pass
