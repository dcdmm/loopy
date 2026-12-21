"""Loopy's WSL trash. Keep standard Trash records readable by other tools."""
import ctypes
import errno
import hashlib
import json
import os
import re
import stat
import sys
import time
from contextlib import ExitStack, contextmanager
from urllib.parse import quote_from_bytes

# Only records we created carry this attribute. Legacy records, even ones
# with a Loopy-looking filename, are never candidates for permanent removal.
OWNER = "user.loopy.trash.v1"
LAST_RUN = "user.loopy.lastCleanup.v1"
PAGE_SIZE = 40
UNDO_SECONDS = 300
if sys.platform == "linux":
    import fcntl
    DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW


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


def location():
    data = os.environ.get("XDG_DATA_HOME", "")
    if not os.path.isabs(data):
        data = os.path.expanduser("~/.local/share")
    trash = os.path.join(data, "Trash")
    check_path(trash)
    return trash


def folder(stack, parent, name, create=False, private=False):
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=parent)
        except FileExistsError:
            pass
    fd = os.open(name, (os.O_RDONLY if private else os.O_PATH) | DIRECTORY, dir_fd=parent)
    stack.callback(os.close, fd)
    st = os.fstat(fd)
    if private and (st.st_uid != os.geteuid() or st.st_mode & 0o077):
        raise ValueError("The WSL trash directory is not private to this user.")
    return fd


def trash_dirs(stack, root, create=False):
    home = root
    for part in location()[1:].split("/")[:-1]:
        home = folder(stack, home, part, create)
    bin_fd = folder(stack, home, "Trash", create, private=True)
    return (folder(stack, bin_fd, "files", create, private=True),
            folder(stack, bin_fd, "info", create, private=True))


def item_name(path, nonce):
    if not re.fullmatch("[a-f0-9]{24}", nonce):
        raise ValueError("Invalid trash receipt.")
    # Leave room for the random suffix and .trashinfo, even at NAME_MAX.
    return os.fsencode(os.path.basename(path))[:210].decode("utf-8", "ignore") + "." + nonce


def header(path):
    return ("[Trash Info]\nPath=" + quote_from_bytes(os.fsencode(path)) + "\n").encode()


def receipt(nonce, parent_ino, st, meta):
    fields = (st.st_dev, parent_ino, st.st_dev, st.st_ino, st.st_ctime_ns,
              meta.st_dev, meta.st_ino, meta.st_ctime_ns)
    return nonce + "".join(f".{value:x}" for value in fields)


def discard_record(info, name, meta):
    try:
        if os.path.samestat(meta, entry(info, name)):
            os.unlink(name, dir_fd=info)
    except OSError:
        pass  # A leftover metadata file must not undo a successful move.


def recycle(action, path, ticket=None):
    undo = action == "restore"
    if action not in ("restore", "trash") or undo != (ticket is not None):
        raise ValueError("Invalid trash operation.")
    check_path(path)
    trash = location()
    if os.path.commonpath([trash, path]) in (trash, path):
        raise ValueError("Cannot move the trash, its contents or a parent folder.")

    with ExitStack() as stack:
        # Pin each parent. The final entry, including a dangling link, moves as-is.
        root = folder(stack, None, "/")
        parent = root
        *parts, name = path[1:].split("/")
        for part in parts:
            parent = folder(stack, parent, part)
        origin = os.fstat(parent)
        if not undo:
            original = entry(parent, name)
        files, info = trash_dirs(stack, root, create=not undo)
        nonce = ticket.split(".", 1)[0] if undo else os.urandom(12).hex()
        item = item_name(path, nonce)
        record = item + ".trashinfo"

        if undo:
            fcntl.flock(info, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fd = os.open(record, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=info)
            stack.callback(os.close, fd)
            meta = os.fstat(fd)
            if (not stat.S_ISREG(meta.st_mode) or os.read(fd, len(header(path))) != header(path)
                    or receipt(nonce, origin.st_ino, entry(files, item), meta) != ticket):
                raise ValueError("The trashed item or original folder changed. Check the WSL trash.")
            move(files, item, parent, name)
            discard_record(info, record, meta)
            return {}

        # Persist the recovery information before moving any data.
        fd = os.open(record, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=info)
        stack.callback(os.close, fd)
        when = time.time()
        try:
            body = header(path) + time.strftime("DeletionDate=%Y-%m-%dT%H:%M:%S\n", time.localtime(when)).encode()
            if os.write(fd, body) != len(body):
                raise ValueError("Could not save the WSL trash record.")
            os.fsync(fd)
            if not os.path.samestat(original, entry(parent, name)):
                raise ValueError("The selected item changed. Review it and try again.")
            move(parent, name, files, item)
        except (OSError, ValueError):
            discard_record(info, record, os.fstat(fd))
            raise

        # Attach proof to the metadata only. Other trash tools can restore
        # the original file without leaving Loopy attributes on it.
        st = entry(files, item)
        if not os.path.samestat(st, original):
            raise ValueError("The item changed while moving to the trash.")
        mark = [path, when, origin.st_ino, st.st_ino, st.st_ctime_ns, os.fstat(fd).st_ino]
        try:
            os.setxattr(fd, OWNER, json.dumps(mark).encode(), os.XATTR_CREATE)
        except OSError:
            pass  # Standard trash and undo still work. Never prune an unmarked record.
        return {"trashed": receipt(nonce, origin.st_ino, st, os.fstat(fd))}


def managed(files, info, record):
    """Check the mark, its record and the data inode before trusting any name."""
    item = record[:-len(".trashinfo")]
    nonce = item[-24:]
    if not re.fullmatch(r".*\.[a-f0-9]{24}", item, re.S):
        return None
    if not stat.S_ISREG(entry(info, record).st_mode):
        return None
    fd = os.open(record, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=info)
    try:
        meta = os.fstat(fd)
        if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.geteuid() or meta.st_nlink != 1:
            return None
        path, when, parent, ino, ctime, record_ino = json.loads(os.getxattr(fd, OWNER))
        if type(when) not in (int, float) or not 0 < when < 1e12:
            return None
        if not isinstance(path, str) or not all(type(n) is int and n > 0 for n in (parent, ino, ctime, record_ino)):
            return None
        check_path(path)
        if item != item_name(path, nonce) or meta.st_ino != record_ino or os.read(fd, len(header(path))) != header(path):
            return None
        st = entry(files, item)
        if st.st_ino != ino or st.st_ctime_ns != ctime or st.st_dev != meta.st_dev:
            return None
        return {"path": path, "deletedAt": when, "ticket": receipt(nonce, parent, st, meta)}, st
    finally:
        os.close(fd)


def mount_id(fd):
    # A bind mount may expose a different tree on the same device.
    with open("/proc/self/fdinfo/" + str(fd), encoding="ascii") as stream:
        for line in stream:
            if line.startswith("mnt_id:"):
                return int(line.split()[1])
    raise ValueError("Could not verify the trash mount.")


def visit(parent, name, expected, mount, remove=False, digest=None):
    """Count logical file bytes or remove an entry. Never descend through links or mounts."""
    st = entry(parent, name)
    if expected and (not os.path.samestat(st, expected) or st.st_ctime_ns != expected.st_ctime_ns):
        raise ValueError("An item changed during cleanup.")
    if digest is not None:
        # Include nested names and inode changes even when byte counts match.
        digest.update(os.fsencode(name) + b"\0" + f"{st.st_ino}:{st.st_ctime_ns}/".encode())
    if not stat.S_ISDIR(st.st_mode):
        if remove:
            os.unlink(name, dir_fd=parent)
        return st.st_size
    fd = os.open(name, os.O_RDONLY | DIRECTORY, dir_fd=parent)
    try:
        if not os.path.samestat(st, os.fstat(fd)) or mount_id(fd) != mount:
            raise ValueError("A folder changed or contains a mount point.")
        size = 0
        children = os.listdir(fd)
        if digest is not None:
            children.sort()
        for child in children:
            size += visit(fd, child, None, mount, remove, digest)
    finally:
        os.close(fd)
    if remove:
        os.rmdir(name, dir_fd=parent)
    return size


def inventory(files, info, snapshot):
    rows = []
    mount = mount_id(files)
    for name in os.listdir(info):
        if not name.endswith(".trashinfo"):
            continue
        try:
            checked = managed(files, info, name)
            if checked:
                row, st = checked
                digest = hashlib.sha256() if snapshot else None
                row["size"] = visit(files, name[:-len(".trashinfo")], st, mount, digest=digest)
                if digest:
                    row["tree"] = digest.hexdigest()
                rows.append(row)
        except (OSError, ValueError, TypeError, RecursionError):
            continue  # Skip unreadable, modified and third-party items.
    rows.sort(key=lambda row: (row["deletedAt"], row["ticket"]), reverse=True)
    return rows


def validate_policy(policy):
    limits = {"retentionDays": 3650, "maxSizeGB": 1024, "intervalDays": 365}
    if (not isinstance(policy, dict) or type(policy.get("autoClean")) is not bool
            or set(policy) != set(limits) | {"autoClean"}
            or any(type(policy[key]) is not int or not 1 <= policy[key] <= limit for key, limit in limits.items())):
        raise ValueError("Invalid WSL trash policy.")


def last_run(info):
    try:
        return int(os.getxattr(info, LAST_RUN))
    except OSError as error:
        if error.errno == errno.ENODATA:
            return 0
        raise


def manage(action, payload=None):
    options = json.loads(payload) if payload is not None else {}
    now = int(time.time())
    if action == "cleanup":
        validate_policy(options)
        if not options["autoClean"]:
            return {"removed": 0}
    elif action not in ("list", "empty") or not isinstance(options, dict):
        raise ValueError("Invalid WSL trash request.")

    with ExitStack() as stack:
        root = folder(stack, None, "/")
        try:
            files, info = trash_dirs(stack, root)
        except FileNotFoundError:
            files = info = None
        if action == "cleanup" and info is None:
            return {"removed": 0}
        if action != "list" and info is not None:
            fcntl.flock(info, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == "cleanup" and now - last_run(info) < options["intervalDays"] * 86400:
            return {"removed": 0}

        rows = inventory(files, info, action != "cleanup") if info is not None else []
        total = sum(row["size"] for row in rows)
        if action == "cleanup":
            if not rows:
                return {"removed": 0}
            # Claim this interval before the first removal, even if interrupted.
            os.setxattr(info, LAST_RUN, str(now).encode())
            cutoff = now - options["retentionDays"] * 86400
            limit = options["maxSizeGB"] * (1 << 30)
        else:
            snapshot = hashlib.sha256(json.dumps(rows).encode()).hexdigest()
            if action == "list":
                pages = max(1, (len(rows) + PAGE_SIZE - 1) // PAGE_SIZE)
                page = max(1, min(pages, int(options.get("page", 1))))
                items = rows[(page - 1) * PAGE_SIZE:page * PAGE_SIZE]
                for row in items:
                    del row["tree"]
                return {"items": items, "totalCount": len(rows),
                        "totalBytes": total, "snapshot": snapshot, "page": page, "pages": pages}
            if options.get("snapshot") != snapshot:
                return {"error": "Trash changed. Refresh and confirm again."}

        removed = 0
        mount = mount_id(files) if rows else None
        for row in reversed(rows):
            if action == "cleanup":
                if row["deletedAt"] > now - UNDO_SECONDS or (row["deletedAt"] > cutoff and total <= limit):
                    break
            item = item_name(row["path"], row["ticket"].split(".")[0])
            record = item + ".trashinfo"
            meta = entry(info, record)
            current = managed(files, info, record)
            if not current or current[0]["ticket"] != row["ticket"]:
                return {"error": "Trash changed. Refresh before trying again.", "removed": removed}
            visit(files, item, current[1], mount, remove=True)
            discard_record(info, record, meta)
            total -= row["size"]
            removed += 1
        return {"removed": removed}


if __name__ == "__main__":
    try:
        action = sys.argv[1]
        result = manage(*sys.argv[1:]) if action in ("list", "cleanup", "empty") else recycle(*sys.argv[1:])
    except FileExistsError:
        result = {"error": "An item already exists at the destination. Nothing was overwritten."}
    except BlockingIOError:
        result = {"error": "WSL trash is busy. Try again."}
    except OSError as error:
        result = {"error": "The WSL trash is on another filesystem." if error.errno == errno.EXDEV
                  else "Could not use the WSL trash: " + error.strerror}
    except (ValueError, TypeError, RecursionError) as error:
        result = {"error": str(error)}
    print(json.dumps(result))
