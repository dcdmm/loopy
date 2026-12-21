"""Move a WSL entry to the freedesktop home trash, or undo that exact move."""
import ctypes
import errno
import json
import os
import re
import stat
import sys
import time
from contextlib import ExitStack
from urllib.parse import quote_from_bytes


def move(src, name, dst, target):
    # Ordinary rename can replace a file created even after an existence check.
    # Never fall back to copy/delete across mounts or to an overwriting rename.
    libc = ctypes.CDLL(None, use_errno=True)
    if not hasattr(libc, "renameat2"):
        raise ValueError("This WSL distribution does not support safe trash moves.")
    if libc.renameat2(src, os.fsencode(name), dst, os.fsencode(target), 1):  # RENAME_NOREPLACE
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def entry(folder, name):
    return os.stat(name, dir_fd=folder, follow_symlinks=False)


def check_path(path):
    if not path.startswith("/") or any(p in ("", ".", "..") for p in path[1:].split("/")):
        raise ValueError("Choose an absolute file or folder path.")


def recycle(action, path, ticket=None):
    undo = action == "restore"
    if action not in ("restore", "trash") or undo != (ticket is not None):
        raise ValueError("Invalid trash operation.")
    check_path(path)
    data = os.environ.get("XDG_DATA_HOME", "")
    if not os.path.isabs(data):
        data = os.path.expanduser("~/.local/share")
    trash = os.path.join(data, "Trash")
    check_path(trash)
    if os.path.commonpath([trash, path]) in (trash, path):
        raise ValueError("Cannot move the trash, its contents or a parent folder.")

    with ExitStack() as stack:
        # Pin each folder and refuse links anywhere along the path. The final
        # entry, including a dangling link, moves as-is without dereferencing.
        def folder(parent, name, create=False, private=False):
            if create:
                try:
                    os.mkdir(name, 0o700, dir_fd=parent)
                except FileExistsError:
                    pass
            fd = os.open(name, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            stack.callback(os.close, fd)
            st = os.fstat(fd)
            if private and (st.st_uid != os.geteuid() or st.st_mode & 0o077):
                raise ValueError("The WSL trash directory is not private to this user.")
            return fd

        root = folder(None, "/")
        parent = root
        *parts, name = path[1:].split("/")
        for part in parts:
            parent = folder(parent, part)
        origin = os.fstat(parent)
        if not undo:
            original = entry(parent, name)
        home = root
        for part in trash[1:].split("/")[:-1]:
            home = folder(home, part, create=not undo)
        bin_fd = folder(home, "Trash", create=not undo, private=True)
        files = folder(bin_fd, "files", create=not undo, private=True)
        info = folder(bin_fd, "info", create=not undo, private=True)

        nonce = ticket.split(".", 1)[0] if undo else os.urandom(12).hex()
        if not re.fullmatch("[a-f0-9]{24}", nonce):
            raise ValueError("Invalid trash receipt.")
        # Leave room for the random suffix and .trashinfo, even at NAME_MAX.
        item = os.fsencode(name)[:210].decode("utf-8", "ignore") + "." + nonce
        record = item + ".trashinfo"
        header = ("[Trash Info]\nPath=" + quote_from_bytes(os.fsencode(path)) + "\n").encode()

        def receipt(meta):
            st = entry(files, item)
            fields = (origin.st_dev, origin.st_ino, st.st_dev, st.st_ino, st.st_ctime_ns,
                      meta.st_dev, meta.st_ino, meta.st_ctime_ns)
            return nonce + "".join(f".{value:x}" for value in fields)

        def discard_record(fd):
            try:
                if os.path.samestat(os.fstat(fd), entry(info, record)):
                    os.unlink(record, dir_fd=info)
            except OSError:
                pass  # A leftover metadata file must not undo a successful move.

        if undo:
            fd = os.open(record, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=info)
            stack.callback(os.close, fd)
            meta = os.fstat(fd)
            if (not stat.S_ISREG(meta.st_mode) or os.read(fd, len(header)) != header
                    or receipt(meta) != ticket):
                raise ValueError("The trashed item or original folder changed. Check the WSL trash.")
            move(files, item, parent, name)
            discard_record(fd)
            return {}

        # Reserve and persist the recovery information before moving any data.
        fd = os.open(record, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=info)
        stack.callback(os.close, fd)
        try:
            body = header + time.strftime("DeletionDate=%Y-%m-%dT%H:%M:%S\n").encode()
            if os.write(fd, body) != len(body):
                raise ValueError("Could not save the WSL trash record.")
            os.fsync(fd)
            if not os.path.samestat(original, entry(parent, name)):
                raise ValueError("The selected item changed. Review it and try again.")
            move(parent, name, files, item)
        except (OSError, ValueError):
            discard_record(fd)
            raise
        return {"trashed": receipt(os.fstat(fd))}


if __name__ == "__main__":
    try:
        result = recycle(*sys.argv[1:])
    except FileExistsError:
        result = {"error": "An item already exists at the destination. Nothing was overwritten."}
    except OSError as error:
        result = {"error": "The WSL trash is on another filesystem." if error.errno == errno.EXDEV
                  else "Could not use the WSL trash: " + error.strerror}
    except ValueError as error:
        result = {"error": str(error)}
    print(json.dumps(result))
