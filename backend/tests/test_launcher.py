from __future__ import annotations

import base64
import socket
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path
from urllib.request import ProxyHandler, build_opener

FRONTEND_V2 = Path(__file__).resolve().parents[2]
for p in (FRONTEND_V2, FRONTEND_V2 / "backend"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from app import report_font
from desktop_exe.icon_gen import generate_brand_ico
from desktop_exe.launcher import EmbeddedServer, ReportSaveBridge, _offline_runtime


class TestDesktopLauncher(unittest.TestCase):
    def test_offline_manifest_rejects_incomplete_runtime(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertIsNone(_offline_runtime(root))
            (root / "offline-release.json").write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "WebView2"):
                _offline_runtime(root)

    def test_offline_report_keeps_system_font_and_falls_back_to_bundled_font(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            system = root / "Windows" / "Fonts" / "Deng.ttf"
            bundled = root / "fonts" / "SourceHanSansSC-Regular.otf"
            for font in (system, bundled):
                font.parent.mkdir(parents=True)
                font.touch()
            with mock.patch.dict("os.environ", {"WINDIR": str(root / "Windows"), "AFROCE_PDF_FONT": ""}):
                with mock.patch.object(sys, "frozen", True, create=True):
                    with mock.patch.object(sys, "executable", str(root / "app.exe")):
                        with mock.patch.object(report_font, "_CACHED", None):
                            self.assertEqual(report_font.resolve_report_font(), system)
                            system.unlink()
                            self.assertEqual(report_font.resolve_report_font(), bundled)

    def test_report_save_suffix_change_preserves_existing_pdf(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            existing = Path(tmp) / "report.pdf"
            existing.write_bytes(b"%PDF-old")
            selected_path = existing.with_suffix(".txt")
            with mock.patch.dict("os.environ", {"AFROCE_PDF_SAVE_MODE": "", "AFROCE_PDF_SAVE_DIR": ""}):
                with mock.patch("desktop_exe.launcher._pick_pdf_save_path", return_value=str(selected_path)):
                    result = ReportSaveBridge().save_report_pdf(
                        "report.pdf", base64.b64encode(b"%PDF-new").decode("ascii")
                    )
            self.assertEqual(result["status"], "saved")
            self.assertEqual(existing.read_bytes(), b"%PDF-old")
            self.assertEqual(Path(result["path"]).read_bytes(), b"%PDF-new")

    def test_generate_brand_ico(self) -> None:
        src = FRONTEND_V2 / "src" / "assets" / "brand-logo.png"
        with tempfile.TemporaryDirectory() as tmp:
            dst = Path(tmp) / "brand.ico"
            out = generate_brand_ico(src, dst)
            self.assertTrue(out.is_file())
            self.assertGreater(out.stat().st_size, 1000)
            from PIL import Image

            with Image.open(out) as icon:
                for size in (16, 32, 256):
                    frame = icon.ico.getimage((size, size))
                    self.assertLessEqual(frame.getpixel((0, 0))[3], 1)
                    self.assertGreaterEqual(frame.getpixel((size // 2, size // 2))[3], 245)

    def test_embedded_server_starts_serves_and_releases_port(self) -> None:
        dist_dir = FRONTEND_V2 / "dist"
        srv = EmbeddedServer(dist_dir=dist_dir, host="127.0.0.1", port=0)
        port = srv.port
        srv.start(timeout_s=8.0)
        try:
            opener = build_opener(ProxyHandler({}))
            with opener.open(f"http://127.0.0.1:{port}/api/v1/health", timeout=2.0) as resp:
                self.assertEqual(resp.status, 200)
        finally:
            srv.stop(timeout_s=5.0)

        # 关闭后端口应立即释放，允许重新绑定
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("127.0.0.1", port))


if __name__ == "__main__":
    unittest.main()
