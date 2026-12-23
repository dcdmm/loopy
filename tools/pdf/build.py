"""Maintainer build. No network access or Go toolchain is needed at install time."""

import hashlib
import os
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
# https://github.com/bblanchon/pdfium-binaries/releases/tag/chromium/8218
UPSTREAM = "b2618ee0062c49b784d42457f8ec9a7fa600f2068f3a3da29abed81966eae6ec"


def build(source):
    if hashlib.sha256(source.read_bytes()).hexdigest() != UPSTREAM:
        raise SystemExit("Expected pdfium-win-x64.tgz from chromium/8218")
    files = {}
    with tarfile.open(source, "r:gz") as release:
        for member in release:
            if member.isfile() and (member.name in ("bin/pdfium.dll", "LICENSE", "VERSION", "args.gn")
                                    or member.name.startswith("licenses/")):
                files[member.name.removeprefix("bin/")] = release.extractfile(member).read()
    if hashlib.sha256(files["pdfium.dll"]).hexdigest() not in (HERE / "render_windows.go").read_text():
        raise SystemExit("Update the DLL pin in render_windows.go")
    go = Path(subprocess.check_output(["go", "env", "GOROOT"], text=True).strip())
    files["licenses/go.txt"] = (go / "LICENSE").read_bytes()
    with tempfile.TemporaryDirectory(dir=HERE) as tmp:
        exe = Path(tmp) / "loopy-pdf.exe"
        subprocess.run(["go", "build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid=",
                        "-o", exe, "render_windows.go", "worker_windows.go"], cwd=HERE, check=True,
                       env=dict(os.environ, GOOS="windows", GOARCH="amd64", CGO_ENABLED="0"))
        files[exe.name] = exe.read_bytes()
    target = HERE / "windows-x64.zip"
    with zipfile.ZipFile(target, "w") as archive:
        for name, data in sorted(files.items()):
            archive.writestr(zipfile.ZipInfo(name), data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    print("PDF_ARCHIVE_SHA256 =", repr(hashlib.sha256(target.read_bytes()).hexdigest()))


if __name__ == "__main__":
    build(Path(sys.argv[1]))
