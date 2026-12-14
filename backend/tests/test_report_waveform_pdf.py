from __future__ import annotations

import base64
from io import BytesIO
import math
from pathlib import Path
import shutil
import struct
import sys
import tempfile
import time
import unittest

from fastapi.testclient import TestClient
import fitz
from PIL import Image

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.archive_cipher import connect_database
from app.main import create_app  # noqa: E402
from app.schemas import FinalPointResult, SimRecordWrite  # noqa: E402
from app.sim_store import SimRecordStore  # noqa: E402


def _make_b64(freq: list[float], pk: list[float], avg: list[float], qp: list[float]) -> str:
    n = len(freq)
    buf = bytearray(n * 4 * 8)
    for i in range(n):
        struct.pack_into("<d", buf, i * 8, freq[i])
        struct.pack_into("<d", buf, n * 8 + i * 8, pk[i])
        struct.pack_into("<d", buf, n * 16 + i * 8, avg[i])
        struct.pack_into("<d", buf, n * 24 + i * 8, qp[i])
    return base64.b64encode(bytes(buf)).decode("ascii")


def _limit_spec(*, missing_b: bool = False) -> dict:
    spec = {
        "id": "cispr32_b",
        "name": "CISPR 32 Class B",
        "labelA": "限值 A (QP/PK)",
        "labelB": "限值 B (AVG)",
        "segments": [
            {
                "f0Hz": 150_000.0,
                "f1Hz": 500_000.0,
                "limitA0": 66.0,
                "limitA1": 56.0,
                "limitB0": 56.0,
                "limitB1": 46.0,
                "interp": "LOG",
            },
            {
                "f0Hz": 500_000.0,
                "f1Hz": 5_000_000.0,
                "limitA0": 56.0,
                "limitA1": 56.0,
                "limitB0": 46.0,
                "limitB1": 46.0,
                "interp": "LOG",
            },
            {
                "f0Hz": 5_000_000.0,
                "f1Hz": 30_000_000.0,
                "limitA0": 60.0,
                "limitA1": 60.0,
                "limitB0": 50.0,
                "limitB1": 50.0,
                "interp": "LOG",
            },
        ],
    }
    if missing_b:
        spec["missingLimitB"] = True
        spec["missingNotice"] = "未指定限值 B（已保持缺失）"
    return spec


class TestReportWaveformPdf(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="ce-rpt-wf-"))
        self.db_path = self.tmp_dir / "sim_rpt.sqlite3"

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _wait_final(self, client: TestClient, task_id: str) -> dict:
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            r = client.get(f"/api/v1/final-tasks/{task_id}")
            self.assertEqual(r.status_code, 200)
            body = r.json()
            if body["status"] != "running":
                return body
            time.sleep(0.02)
        self.fail("Final task timeout")

    def test_20k_waveform_report_preview_chart_and_pdf_pagination_match(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        n = 20_000
        log_min = math.log10(150_000.0)
        log_max = math.log10(30_000_000.0)
        freq = [10 ** (log_min + (log_max - log_min) * (i / (n - 1))) for i in range(n)]
        pk = [42.0 + (22.0 if i == 5000 else 0.0) for i in range(n)]
        avg = [float("nan") if 6000 <= i < 6100 else 32.0 for i in range(n)]
        qp = [float("nan") for _ in range(n)]
        b64 = _make_b64(freq, pk, avg, qp)

        with TestClient(app) as client:
            f_resp = client.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "offline",
                    "detectors": "qp_avg",
                    "stepDelayMs": 1,
                    "points": [
                        {
                            "markerId": "mk-1",
                            "rawIndex": 5000,
                            "freqHz": freq[5000],
                            "prescanDetector": "PK",
                            "prescanReadingDb": pk[5000],
                        }
                    ],
                    "prescanSnapshot": {
                        "pointCount": n,
                        "totalPoints": n,
                        "prescanStatus": "completed",
                        "limitSpec": _limit_spec(missing_b=True),
                        "markers": [
                            {
                                "id": "mk-1",
                                "rawIndex": 5000,
                                "freqHz": freq[5000],
                                "detector": "PK",
                                "readingDb": pk[5000],
                            }
                        ],
                        "traceB64": b64,
                    },
                },
            )
            self.assertEqual(f_resp.status_code, 201)
            tid = f_resp.json()["taskId"]
            self._wait_final(client, tid)
            s_resp = client.post(
                "/api/v1/sim-records",
                json={"idempotencyKey": f"idem-{tid}", "finalTaskId": tid, "eutProduct": "波形报告"},
            )
            self.assertEqual(s_resp.status_code, 201)
            rec_id = s_resp.json()["record"]["recordId"]

            rpt = client.get(f"/api/v1/sim-records/{rec_id}/report").json()
            self.assertEqual(rpt["waveform"]["status"], "available")
            self.assertEqual(rpt["pagination"]["pageCount"], 1)
            self.assertEqual(rpt["pagination"]["pages"][0]["pageType"], "points_with_waveform")

            png_resp = client.get(rpt["waveform"]["chartUrl"])
            self.assertEqual(png_resp.status_code, 200)
            self.assertEqual(png_resp.headers["content-type"], "image/png")
            img = Image.open(BytesIO(png_resp.content))
            self.assertEqual(img.size, (1662, 996))

            pdf_resp = client.get(f"/api/v1/sim-records/{rec_id}/report.pdf")
            self.assertEqual(pdf_resp.status_code, 200)
            with fitz.open(stream=pdf_resp.content, filetype="pdf") as doc:
                self.assertEqual(doc.page_count, 1)
                page = doc[0]
                self.assertAlmostEqual(page.rect.width, 595.28, places=1)
                self.assertAlmostEqual(page.rect.height, 841.89, places=1)
                self.assertIn("模拟测试", page.get_text())
                self.assertIn("第 1 / 1 页", page.get_text())
                chart = page.get_image_rects(page.get_images()[0][0])[0]
                sequence = page.search_for("序号")[0]
                self.assertLess(chart.y1, sequence.y0)

    def test_partial_prescan_long_table_legacy_missing_and_corrupted_snapshot(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        n_partial = 60
        freq = [150_000.0 + i * 25_000.0 for i in range(n_partial)]
        pk = [48.0 + (i % 5) for i in range(n_partial)]
        avg = [36.0 for _ in range(n_partial)]
        qp = [float("nan") for _ in range(n_partial)]
        b64 = _make_b64(freq, pk, avg, qp)

        pts_input = [
            {
                "markerId": f"mk-{i}",
                "rawIndex": i,
                "freqHz": freq[i],
                "prescanDetector": "PK",
                "prescanReadingDb": pk[i],
            }
            for i in range(28)
        ]
        markers_input = [
            {
                "id": f"mk-{i}",
                "rawIndex": i,
                "freqHz": freq[i],
                "detector": "PK",
                "readingDb": pk[i],
            }
            for i in range(28)
        ]

        with TestClient(app) as client:
            f_resp = client.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "offline",
                    "detectors": "qp_avg",
                    "stepDelayMs": 1,
                    "points": pts_input,
                    "prescanSnapshot": {
                        "pointCount": n_partial,
                        "totalPoints": 20000,
                        "prescanStatus": "paused",
                        "limitSpec": _limit_spec(),
                        "markers": markers_input,
                        "traceB64": b64,
                    },
                },
            )
            self.assertEqual(f_resp.status_code, 201)
            tid = f_resp.json()["taskId"]
            self._wait_final(client, tid)
            s_resp = client.post(
                "/api/v1/sim-records",
                json={"idempotencyKey": f"idem-{tid}", "finalTaskId": tid, "eutProduct": "长表部分"},
            )
            self.assertEqual(s_resp.status_code, 201)
            rec_id = s_resp.json()["record"]["recordId"]

            rpt = client.get(f"/api/v1/sim-records/{rec_id}/report").json()
            self.assertEqual(rpt["waveform"]["status"], "available")
            self.assertFalse(rpt["waveform"]["prescanComplete"])
            self.assertIn("预扫未完成", rpt["waveform"]["notice"])
            # 第一页波形和测点同页，超出部分延续到后页
            self.assertGreaterEqual(rpt["pagination"]["pageCount"], 2)
            self.assertEqual(rpt["pagination"]["pages"][0]["pageType"], "points_with_waveform")

            pdf_resp = client.get(f"/api/v1/sim-records/{rec_id}/report.pdf")
            self.assertEqual(pdf_resp.status_code, 200)
            with fitz.open(stream=pdf_resp.content, filetype="pdf") as doc:
                self.assertEqual(doc.page_count, rpt["pagination"]["pageCount"])
                self.assertGreaterEqual(len(doc[0].get_images()), 1)
                self.assertIn("模拟测试", doc[0].get_text())

            # 元数据未发现的二进制损坏保留分页，波形页以错误说明替代。
            with connect_database(self.db_path) as conn:
                original_blob = conn.execute(
                    "SELECT trace_blob FROM sim_record_waveforms WHERE record_id = ?", (rec_id,)
                ).fetchone()[0]
                conn.execute("UPDATE sim_record_waveforms SET trace_blob = ? WHERE record_id = ?", (b"bad-zlib", rec_id))
            self.assertEqual(client.get(f"/api/v1/sim-records/{rec_id}/report-chart.png").status_code, 422)
            pdf_bad_trace = client.get(f"/api/v1/sim-records/{rec_id}/report.pdf")
            self.assertEqual(pdf_bad_trace.status_code, 200)
            with fitz.open(stream=pdf_bad_trace.content, filetype="pdf") as doc:
                self.assertEqual(doc.page_count, rpt["pagination"]["pageCount"])
                self.assertIn("已损坏", doc[0].get_text())
                self.assertFalse(doc[0].get_images())

            # 元数据损坏时测点报告仍可用，report-chart.png 返回 422。
            with connect_database(self.db_path) as conn:
                conn.execute(
                    "UPDATE sim_record_waveforms SET trace_blob = ?, limit_spec_json = ? WHERE record_id = ?",
                    (original_blob, '{"segments":[null]}', rec_id),
                )
                conn.commit()

            rpt_corrupt = client.get(f"/api/v1/sim-records/{rec_id}/report").json()
            self.assertEqual(rpt_corrupt["waveform"]["status"], "corrupted")
            self.assertIn("已损坏", rpt_corrupt["waveform"]["notice"])
            self.assertEqual(
                [p["pageType"] for p in rpt_corrupt["pagination"]["pages"]],
                ["points"] * rpt_corrupt["pagination"]["pageCount"],
            )
            png_corrupt = client.get(f"/api/v1/sim-records/{rec_id}/report-chart.png")
            self.assertEqual(png_corrupt.status_code, 422)
            pdf_corrupt = client.get(f"/api/v1/sim-records/{rec_id}/report.pdf")
            self.assertEqual(pdf_corrupt.status_code, 200)
            with fitz.open(stream=pdf_corrupt.content, filetype="pdf") as doc:
                self.assertEqual(doc.page_count, rpt_corrupt["pagination"]["pageCount"])
                self.assertIn("已损坏", doc[0].get_text())

        # 旧记录无波形 -> 报告与 PDF 注明「该记录未保存波形」
        store = SimRecordStore(db_path=self.db_path)
        legacy, _ = store.save_record(
            SimRecordWrite(
                idempotencyKey="legacy-rpt-no-wf",
                finalTaskId="final_legacy_rpt",
                sourceMode="offline",
                detectors="qp_avg",
                finalStatus="completed",
                eutProduct="无波形旧记录",
                points=[
                    FinalPointResult(
                        markerId="mk-1",
                        rawIndex=1,
                        freqHz=500_000.0,
                        prescanDetector="PK",
                        prescanReadingDb=50.0,
                        status="completed",
                        qpDb=45.0,
                        qpLimitDb=56.0,
                        qpMarginDb=11.0,
                        qpPass=True,
                        avgDb=37.0,
                        avgLimitDb=46.0,
                        avgMarginDb=9.0,
                        avgPass=True,
                    )
                ],
                waveform=None,
            )
        )
        with TestClient(app) as client:
            rpt_leg = client.get(f"/api/v1/sim-records/{legacy.recordId}/report").json()
            self.assertEqual(rpt_leg["waveform"]["status"], "missing")
            self.assertIn("未保存波形", rpt_leg["waveform"]["notice"])
            self.assertEqual(rpt_leg["pagination"]["pageCount"], 1)
            pdf_leg = client.get(f"/api/v1/sim-records/{legacy.recordId}/report.pdf")
            self.assertEqual(pdf_leg.status_code, 200)
            with fitz.open(stream=pdf_leg.content, filetype="pdf") as doc:
                self.assertEqual(doc.page_count, 1)
                self.assertIn("该记录未保存波形", doc[0].get_text())
