"""Short-lived Windows helper. Print a version or stage one GPUI-readable image.

Run with isolated Python, without site packages. Unusual images are left to
the normal Windows decoder. Only the private preview directory is writable.
"""

import json
import os
import stat
import sys


def version(s):
    # Same units and epoch as LastWriteTimeUtc.Ticks in the WIC fallback.
    ticks = s.st_mtime_ns // 100 + 621355968000000000
    return {"key": f"{s.st_size} {ticks}", "size": s.st_size,
            "identity": f"{s.st_dev}:{s.st_ino}:{s.st_ctime_ns}"}


def png(data):
    import struct
    import zlib
    if len(data) < 33 or not data.startswith(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"):
        return
    w, h, depth, color, compression, filters, interlace = struct.unpack_from(">IIBBBBB", data, 16)
    channels = {0: 1, 2: 3, 4: 2, 6: 4}.get(color)
    if (not channels or depth != 8 or compression or filters or interlace
            or not (0 < w <= 2400 and 0 < h <= 2400)):
        return
    # GPUI has no image error callback. Verify the chunks and a bounded
    # raster before publishing the original, without generating another PNG.
    pos, blocks = 8, []
    while pos + 12 <= len(data):
        n, kind = struct.unpack_from(">I4s", data, pos)
        end = pos + 8 + n
        if end + 4 > len(data) or zlib.crc32(data[pos+4:end]) != struct.unpack_from(">I", data, end)[0]:
            return
        if kind == b"IDAT":
            blocks.append(data[pos+8:end])
        elif kind == b"IEND":
            if n or end + 4 != len(data):
                return
            stride = w * channels + 1
            decoder = zlib.decompressobj()
            try:
                pixels = decoder.decompress(b"".join(blocks), stride * h + 1)
            except zlib.error:
                return
            if decoder.eof and len(pixels) == stride * h and max(pixels[::stride]) <= 4:
                return w, h
            return
        elif kind == b"acTL" or (kind != b"IHDR" and kind[0] < 97):
            return
        pos = end + 4


def valid_table(kind, block):
    pos = 0
    while pos < len(block):
        table = block[pos]
        pos += 1
        if kind == 0xdb:  # One 8-bit quantization table per 64 values.
            if table > 3 or 0 in block[pos:pos+64]:
                return False
            pos += 64
        else:
            # Each Huffman table has 16 code-length counts followed by
            # the corresponding symbols. Reject oversubscribed code trees.
            if table not in (0, 1, 2, 3, 16, 17, 18, 19):
                return False
            counts = block[pos:pos+16]
            left = 1
            for count in counts:
                left = left * 2 - count
                if left <= 0:
                    return False
            symbols = sum(counts)
            if not 0 < symbols <= 256:
                return False
            pos += 16 + symbols
    return 0 < pos == len(block)


def jpeg(data):
    # Restrict the fast path to baseline grayscale/RGB with no EXIF
    # orientation. Progressive scans, CMYK, etc. use the normal decoder.
    if not data.startswith(b"\xff\xd8") or not data.endswith(b"\xff\xd9"):
        return
    pos, dimensions, tables = 2, None, set()
    while pos + 4 <= len(data) and data[pos] == 255:
        kind = data[pos+1]
        size = int.from_bytes(data[pos+2:pos+4], "big")
        end = pos + 2 + size
        if size < 2 or end >= len(data):
            return
        # APP1 also carries XMP. Only EXIF changes the decode path.
        if kind == 0xe1 and data.startswith(b"Exif", pos + 4):
            return
        if kind == 0xc0:
            if size < 11 or data[pos+4] != 8 or data[pos+9] not in (1, 3):
                return
            h = int.from_bytes(data[pos+5:pos+7], "big")
            w = int.from_bytes(data[pos+7:pos+9], "big")
            if size != 8 + 3 * data[pos+9] or not (0 < w <= 2400 and 0 < h <= 2400):
                return
            dimensions = w, h
        elif kind in (0xdb, 0xc4):
            if not valid_table(kind, data[pos+4:end]):
                return
            tables.add(kind)
        elif kind == 0xda:
            if size >= 8 and len(tables) == 2 and end < len(data) - 2:
                return dimensions
            return
        elif kind < 0xe0 and kind != 0xdd:
            return
        pos = end


def snapshot(path, directory, expected, limit):
    s = os.stat(path)
    if not stat.S_ISREG(s.st_mode):
        raise FileNotFoundError(path)
    info = version(s)
    if not directory:
        return {"info": info}
    if expected and info["key"] != expected:
        sys.exit(17)
    if s.st_size > int(limit):
        sys.exit(19)
    if s.st_size > 16 * 1024 * 1024:
        return None
    with open(path, "rb") as source:
        data = source.read(s.st_size + 1)
        # Windows can report different ctimes for a path and its handle.
        # Compare that field only between the two path-based stat calls.
        opened = os.fstat(source.fileno())
        if (len(data) != s.st_size or not os.path.samestat(s, opened)
                or s.st_mtime_ns != opened.st_mtime_ns or s.st_size != opened.st_size):
            sys.exit(17)
    ext = "png" if path.lower().endswith(".png") else "jpg"
    dimensions = png(data) if ext == "png" else jpeg(data)
    if not dimensions:
        return None
    if version(os.stat(path)) != info:
        sys.exit(17)
    with open(os.path.join(directory, "image." + ext), "xb") as target:
        target.write(data)
    return {"info": info, "ext": ext, "width": dimensions[0], "height": dimensions[1]}


if __name__ == "__main__":
    try:
        print(json.dumps(snapshot(*sys.argv[1:])))
    except FileNotFoundError:
        sys.exit(20)
    except (OSError, ValueError):
        print("null")
