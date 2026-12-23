"""Exercise the verified offline PDF release in a disposable Herdr profile."""
import hashlib
import json
import os
import stat
import struct
import subprocess
import time
import unittest
from unittest.mock import patch

from test_install import HerdrProfile, installer


class PdfInstallTests(HerdrProfile):
    def setUp(self):
        super().setUp()
        self.exe = self.app / installer.PDF_EXE
        self.dll = self.app / installer.PDF_DLL
        self.record = self.app / installer.MANIFEST

    def publish(self, upgrade=False):
        with patch.object(installer, "bundle", installer.pdf_files), \
                patch.object(subprocess, "run", side_effect=AssertionError("unexpected build or download")):
            installer.install(self.app, upgrade=upgrade)

    def test_upgrade_adds_only_verified_binaries_and_their_licenses(self):
        with patch.object(installer, "bundle", return_value=[]):
            installer.install(self.app)
        self.assertFalse(installer.pdf_installed(self.app))
        self.publish(True)
        self.assertTrue(installer.pdf_installed(self.app))
        files = json.loads(self.record.read_bytes())["files"]
        for file in (self.exe, self.dll):
            data = file.read_bytes()
            self.assertEqual(data[:2], b"MZ")
            self.assertEqual(hashlib.sha256(data).hexdigest(), files[file.relative_to(self.app).as_posix()])
        self.assertIn(files[installer.PDF_DLL], (installer.ROOT / "tools/pdf/render_windows.go").read_text())
        for name in ("LICENSE", "licenses/pdfium.txt", "licenses/go.txt", "licenses/rust-library.html"):
            self.assertIn("loopy/pdf/" + name, files)
        self.assertIn("pdf_enable_v8 = false", (self.exe.parent / "args.gn").read_text())
        modified = self.exe.stat().st_mtime_ns
        self.publish(True)
        self.assertEqual(self.exe.stat().st_mtime_ns, modified)

    def test_wrong_archive_hash_is_rejected_before_writes(self):
        with patch.object(installer, "PDF_ARCHIVE_SHA256", "0" * 64), self.assertRaisesRegex(SystemExit, "PDFium"):
            self.publish()
        self.assertFalse(self.record.exists())
        self.assertFalse(self.exe.parent.exists())

    def test_upgrade_does_not_replace_an_unknown_dll(self):
        self.publish()
        before = self.record.read_bytes()
        self.dll.write_bytes(b"local\r\n")
        self.assertFalse(installer.pdf_installed(self.app))
        self.assertNotEqual(installer.fingerprint(self.dll), installer.digest(self.dll, b"local\n"))
        with self.assertRaisesRegex(SystemExit, "pdfium.dll"):
            self.publish(True)
        self.assertEqual(self.record.read_bytes(), before)
        self.assertEqual(self.dll.read_bytes(), b"local\r\n")

    @unittest.skipIf(os.name == "nt", "WSL file modes")
    def test_wsl_uses_an_executable_staging_copy_and_repairs_a_lost_execute_bit(self):
        self.publish()
        self.assertTrue(self.exe.stat().st_mode & stat.S_IXUSR)
        self.exe.chmod(0o600)
        self.publish(True)
        self.assertEqual(stat.S_IMODE(self.exe.stat().st_mode), 0o700)

    @unittest.skipUnless(os.name == "nt" or os.environ.get("LOOPY_TEST_WSL_PDF") == "1",
                         "requires Windows or opt-in WSL interop")
    def test_real_windows_renderer(self):
        self.publish()
        folder = self.app / "预览 [1] it's a file"
        folder.mkdir()
        original, source, image = folder / "测试.PDF", folder / "file.pdf", folder / "page-1.png"
        pdf = b"%PDF-1.4\n"
        offsets = []
        for obj in (b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
                    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << >> >>"):
            offsets.append(len(pdf))
            pdf += b"%d 0 obj\n%s\nendobj\n" % (len(offsets), obj)
        xref = len(pdf)
        pdf += b"xref\n0 4\n0000000000 65535 f \n"
        pdf += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
        pdf += b"trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % xref
        original.write_bytes(pdf)

        def host(path):
            if os.name == "nt":
                return str(path)
            return subprocess.check_output(["wslpath", "-w", path], text=True).strip()

        def invoke(*args, code=0):
            result = subprocess.run([self.exe, *args], capture_output=True, timeout=15, text=True)
            self.assertEqual(result.returncode, code, result.stderr)
            return result.stdout.strip()

        before = invoke("--snapshot", host(original))
        self.assertEqual(invoke("--snapshot", host(original), host(source)), before)
        self.assertEqual(source.read_bytes(), pdf)
        self.assertEqual(invoke(host(source)), "1")
        self.assertEqual(invoke(host(source), "1", "160", host(image)), "160 80")
        self.assertEqual(struct.unpack(">II", image.read_bytes()[16:24]), (160, 80))
        image.unlink()
        invoke(host(source), "2", "1800", host(image), code=2)
        invoke(host(source), "1", "99999", host(image), code=2)
        self.assertFalse(image.exists())

        # The native open stages, counts and renders in one process. A
        # request for a removed page clamps to the new end of the document.
        source.unlink()
        opened = invoke("--open", host(source), "20", host(image), host(original))
        self.assertEqual(opened.splitlines(), [before, "1 1 1800 900"])
        self.assertEqual(source.read_bytes(), pdf)
        native_page = image.read_bytes()
        self.assertEqual(struct.unpack(">II", native_page[16:24]), (1800, 900))
        invoke("--open", host(source), "1", host(image), host(original), code=10)
        image.unlink()
        self.assertEqual(invoke("--open", host(source), "1", host(image)), "1 1 1800 900")
        self.assertEqual(image.read_bytes(), native_page)

        # The editor can't stream stdin. Exercise the real request channel,
        # including recovery from a rejected request and closing all handles.
        cache = self.app / "data/file-editor-preview"
        channel = cache / "worker.1798018528731-abc"
        channel.mkdir(parents=True)
        staged = cache / "preview.1798018528731-test" / "file.pdf"
        staged.parent.mkdir()
        with subprocess.Popen([self.exe, "--serve", host(channel)]) as worker:
            def request(n, *args):
                path = channel / f"{n}.req"
                payload = json.dumps(args)
                if n == 1:
                    path.write_text(payload)
                    time.sleep(0.1)
                    self.assertFalse((channel / "1.json").exists())
                path.write_text(payload + "\n")
                response = channel / f"{n}.json"
                deadline = time.monotonic() + 8
                while not response.exists():
                    self.assertIsNone(worker.poll())
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.01)
                return json.loads(response.read_bytes())

            try:
                result = request(1, "--open", host(staged), "1", host(staged) + ".png", host(original))
                self.assertEqual(result["code"], 0)
                self.assertEqual(result["stdout"].splitlines(), [before, "1 1 1800 900"])
                self.assertEqual(staged.with_suffix(".pdf.png").read_bytes(), native_page)
                outside = cache / "page-1-1.png"
                self.assertEqual(request(2, host(staged), "1", "1800", host(outside))["code"], 2)
                self.assertFalse(outside.exists())
                self.assertEqual(request(3, "--open", host(original), "1", host(original) + ".png")["code"], 2)
                tile = staged.parent / "page--1-2.png"
                result = request(4, "--thumbs", host(staged), "1", host(tile))
                self.assertEqual(result, {"code": 0, "stdout": "160 80\n"})
                self.assertTrue(tile.is_file())
                staged.unlink()
                result = request(5, "--snapshot", host(original))
                self.assertEqual(result, {"code": 0, "stdout": before + "\n"})
                self.assertFalse(staged.exists())
                self.assertEqual(request(6, "--snapshot", host(image))["code"], 2)
                self.assertEqual(request(7, "--snapshot", "/linux.pdf")["code"], 2)
                self.assertEqual(request(8, "--snapshot", host(original), host(outside))["code"], 2)
                self.assertEqual(request(9, "--snapshot", host(original), host(staged))["code"], 0)
                self.assertEqual(staged.read_bytes(), pdf)
                self.assertIsNone(worker.poll())
            finally:
                (channel / "stop").touch()
                try:
                    self.assertEqual(worker.wait(timeout=5), 0)
                except subprocess.TimeoutExpired:
                    worker.kill()
                    raise

        # A failed slot in a batch must not overwrite an existing file or
        # prevent the next thumbnail from being produced.
        thumb = folder / "thumb.png"
        batch = invoke("--thumbs", host(source), "1", host(image), "1", host(thumb))
        self.assertEqual(batch.splitlines(), ["0 0", "160 80"])
        self.assertEqual(image.read_bytes(), native_page)
        self.assertEqual(struct.unpack(">II", thumb.read_bytes()[16:24]), (160, 80))
        invoke("--thumbs", host(source), *(["1", host(thumb)] * 7), code=2)
        invoke("--thumbs", host(source), "1", host(original), code=2)
        invoke("--open", host(source), "1", host(folder.parent / "other.png"), code=2)
        self.assertFalse((folder.parent / "other.png").exists())
        with (folder / "oversize.pdf").open("wb") as large:
            large.truncate((50 << 20) + 1)
        source.unlink()
        invoke("--open", host(source), "1", host(image), host(folder / "oversize.pdf"), code=19)
        self.assertFalse(source.exists())
        source.write_bytes(b"invalid")
        invoke(host(source), code=13)
        invoke("--open", host(source), "1", host(image), code=13)
        self.dll.write_bytes(b"invalid")
        invoke(host(source), code=11)
        self.assertEqual(original.read_bytes(), pdf)
