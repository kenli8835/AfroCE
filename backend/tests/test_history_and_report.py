from __future__ import annotations

import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.archive_cipher import connect_database
from app.main import create_app  # noqa: E402
from app.schemas import FinalPointResult, SimRecordWrite  # noqa: E402
from app.sim_store import SimRecordStore  # noqa: E402

try:  # PDF 结构校验用；缺失时相关用例跳过，不算失败
    import pymupdf as _mupdf
except Exception:  # pragma: no cover
    try:
        import fitz as _mupdf  # type: ignore[no-redef]
    except Exception:  # pragma: no cover
        _mupdf = None


def _point(
    index: int,
    *,
    status: str = "completed",
    detectors: str = "qp_avg",
    error: str | None = None,
) -> FinalPointResult:
    freq = 150_000.0 + index * 150_000.0
    measured = status == "completed"
    reading = 41.0 + (index % 5) * 0.5
    limit = 48.0
    want_qp = detectors in ("qp_avg", "qp")
    want_avg = detectors in ("qp_avg", "avg")
    avg_reading = reading - 3.0
    return FinalPointResult(
        markerId=f"mk-{index}",
        rawIndex=index * 11,
        freqHz=freq,
        isSimulated=True,
        prescanDetector="PK",
        prescanReadingDb=40.0 + (index % 3) * 0.4,
        prescanLimitDb=limit,
        prescanMarginDb=8.0 - (index % 3) * 0.4,
        prescanPass=True,
        prescanPickMode="nearest",
        status=status,  # type: ignore[arg-type]
        qpDb=reading if (measured and want_qp) else None,
        qpLimitDb=limit if (measured and want_qp) else None,
        qpMarginDb=(limit - reading) if (measured and want_qp) else None,
        qpPass=(limit >= reading) if (measured and want_qp) else None,
        avgDb=avg_reading if (measured and want_avg) else None,
        avgLimitDb=limit if (measured and want_avg) else None,
        avgMarginDb=(limit - avg_reading) if (measured and want_avg) else None,
        avgPass=(limit >= avg_reading) if (measured and want_avg) else None,
        error=error,
        measuredAt=1_700_000_000.0 if measured else None,
    )


def _points(
    count: int,
    *,
    detectors: str = "qp_avg",
    fail_at: tuple[int, ...] = (),
    cancel_at: tuple[int, ...] = (),
    pending_at: tuple[int, ...] = (),
) -> list[FinalPointResult]:
    out: list[FinalPointResult] = []
    for i in range(count):
        if i in fail_at:
            out.append(_point(i, status="failed", detectors=detectors, error="模拟测量失败：检波器无响应（E-07）"))
        elif i in cancel_at:
            out.append(_point(i, status="cancelled", detectors=detectors, error="用户取消该测点"))
        elif i in pending_at:
            out.append(_point(i, status="pending", detectors=detectors))
        else:
            out.append(_point(i, detectors=detectors))
    return out


class HistoryAndReportTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = Path(tempfile.mkdtemp(prefix="ce-history-"))
        self.db_path = self.tmpdir / "sim.sqlite3"
        self.store = SimRecordStore(self.db_path)
        self._seq = 0

    def tearDown(self) -> None:
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    # ---------- 播种 ----------

    def _seed(
        self,
        *,
        product: str = "空气净化器",
        model: str = "KJ-500",
        created: str = "2026-11-20T10:00:00+08:00",
        detectors: str = "qp_avg",
        final_status: str = "completed",
        points: list[FinalPointResult] | None = None,
        note: str = "",
    ) -> str:
        self._seq += 1
        pts = points if points is not None else _points(4, detectors=detectors)
        completed = sum(1 for p in pts if p.status == "completed")
        failed = sum(1 for p in pts if p.status == "failed")
        write = SimRecordWrite(
            idempotencyKey=f"idem-{self._seq}",
            finalTaskId=f"final-{self._seq}",
            sourceMode="service",
            prescanTaskId="ps-1",
            detectors=detectors,  # type: ignore[arg-type]
            finalStatus=final_status,  # type: ignore[arg-type]
            eutProduct=product,
            eutModel=model,
            eutLine="L1",
            eutNote=note,
            limitAName="限值 A 48 dBuV",
            limitBName="限值 B 48 dBuV",
            points=pts,
        )
        detail, _ = self.store.save_record(write)
        conn = connect_database(str(self.db_path))
        try:
            conn.execute(
                "UPDATE sim_records SET created_at = ?, completed_points = ?, failed_points = ? WHERE record_id = ?",
                (created, completed, failed, detail.recordId),
            )
            conn.commit()
        finally:
            conn.close()
        return detail.recordId

    def _get(self, client: TestClient, url: str) -> dict:
        resp = client.get(url)
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()

    # ---------- 1. 筛选作用于整个模拟库 ----------

    def test_filter_covers_whole_library_not_just_one_page(self) -> None:
        for i in range(15):
            self._seed(product="开关电源", model="S-350", created=f"2026-11-{10 + i % 9:02d}T08:00:00+08:00")
        for i in range(9):
            self._seed(product="功率放大器", model="PA-100", created=f"2026-11-{12 + i:02d}T09:00:00+08:00")

        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            first = self._get(client, "/api/v1/sim-records?product=%E5%BC%80%E5%85%B3%E7%94%B5%E6%BA%90&page=1&pageSize=4")
            self.assertEqual(first["total"], 15)
            self.assertEqual(len(first["records"]), 4)
            self.assertEqual(first["page"], 1)
            self.assertEqual(first["pageSize"], 4)

            last_page = self._get(client, "/api/v1/sim-records?product=%E5%BC%80%E5%85%B3%E7%94%B5%E6%BA%90&page=4&pageSize=4")
            self.assertEqual(last_page["total"], 15)
            self.assertEqual(len(last_page["records"]), 3)

            by_model = self._get(client, "/api/v1/sim-records?model=PA-100&pageSize=50")
            self.assertEqual(by_model["total"], 9)
            self.assertTrue(all(r["eutModel"] == "PA-100" for r in by_model["records"]))

            everything = self._get(client, "/api/v1/sim-records?pageSize=50")
            self.assertEqual(everything["total"], 24)
            stamps = [r["createdAt"] for r in everything["records"]]
            self.assertEqual(stamps, sorted(stamps, reverse=True))

    # ---------- 2. 日期区间（含端点） ----------

    def test_date_range_is_inclusive_and_validated(self) -> None:
        early = self._seed(created="2026-11-18T23:30:00+08:00")
        middle = self._seed(created="2026-11-20T00:10:00+08:00")
        late = self._seed(created="2026-11-22T07:00:00+08:00")

        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            hit = self._get(client, "/api/v1/sim-records?dateFrom=2026-11-20&dateTo=2026-11-20")
            self.assertEqual([r["recordId"] for r in hit["records"]], [middle])

            span = self._get(client, "/api/v1/sim-records?dateFrom=2026-11-18&dateTo=2026-11-22")
            self.assertEqual(span["total"], 3)
            self.assertEqual([r["recordId"] for r in span["records"]], [late, middle, early])

            only_from = self._get(client, "/api/v1/sim-records?dateFrom=2026-11-21")
            self.assertEqual(only_from["total"], 1)

            bad = client.get("/api/v1/sim-records?dateFrom=2026-13-40")
            self.assertEqual(bad.status_code, 400)
            self.assertIn("YYYY-MM-DD", bad.json()["detail"])

            reversed_range = client.get("/api/v1/sim-records?dateFrom=2026-11-22&dateTo=2026-11-01")
            self.assertEqual(reversed_range.status_code, 400)

    # ---------- 3. 空产品/型号（第六阶段老记录）原样返回 ----------

    def test_empty_product_and_model_are_returned_verbatim(self) -> None:
        record_id = self._seed(product="", model="", note="")
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            listing = self._get(client, "/api/v1/sim-records")
            self.assertEqual(listing["records"][0]["eutProduct"], "")
            self.assertEqual(listing["records"][0]["eutModel"], "")

            detail = self._get(client, f"/api/v1/sim-records/{record_id}")
            self.assertEqual(detail["eutProduct"], "")
            self.assertEqual(detail["eutNote"], "")

            report = self._get(client, f"/api/v1/sim-records/{record_id}/report")
            self.assertEqual(report["eut"]["product"], "")
            self.assertEqual(report["eut"]["model"], "")
            self.assertEqual(len(report["rows"]), 4)
            for row in report["rows"]:
                self.assertNotEqual(row["freqLabel"], "")

    # ---------- 4. 报告沿用已保存快照 ----------

    def test_report_uses_saved_snapshot_values(self) -> None:
        record_id = self._seed(
            detectors="qp_avg",
            points=[
                _point(0),
                FinalPointResult(
                    markerId="mk-1",
                    rawIndex=22,
                    freqHz=1_000_000.0,
                    isSimulated=True,
                    prescanDetector="PK",
                    prescanReadingDb=52.5,
                    prescanLimitDb=48.0,
                    prescanMarginDb=-4.5,
                    prescanPass=False,
                    prescanPickMode="range-min-margin",
                    status="completed",
                    qpDb=51.25,
                    qpLimitDb=48.0,
                    qpMarginDb=-3.25,
                    qpPass=False,
                    avgDb=47.5,
                    avgLimitDb=48.0,
                    avgMarginDb=0.5,
                    avgPass=True,
                    measuredAt=1_700_000_000.0,
                ),
            ],
        )
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            report = self._get(client, f"/api/v1/sim-records/{record_id}/report")
        row = report["rows"][1]
        self.assertEqual(row["freqHz"], 1_000_000.0)
        self.assertEqual(row["freqLabel"], "1")
        self.assertEqual(row["prescan"]["readingDb"], 52.5)
        self.assertEqual(row["prescan"]["limitDb"], 48.0)
        self.assertEqual(row["prescan"]["marginDb"], -4.5)
        self.assertEqual(row["prescan"]["verdict"], "fail")
        self.assertEqual(row["prescan"]["verdictLabel"], "超限")
        self.assertEqual(row["qp"]["readingDb"], 51.25)
        self.assertEqual(row["qp"]["marginDb"], -3.25)
        self.assertEqual(row["qp"]["verdictLabel"], "超限")
        self.assertEqual(row["avg"]["readingDb"], 47.5)
        self.assertEqual(row["avg"]["verdictLabel"], "合格")
        self.assertEqual(report["recordId"], record_id)
        self.assertTrue(report["isSimulated"])
        self.assertEqual(report["watermark"], "模拟测试")
        self.assertEqual(report["limitAName"], "限值 A 48 dBuV")
        self.assertEqual(report["rows"][0]["order"], 1)
        self.assertEqual(report["rows"][1]["order"], 2)
        self.assertEqual(report["generatedAt"], report["generatedAt"])

    # ---------- 5. 部分失败/取消/未测 → 整份报告「测量未完成」 ----------

    def test_partial_failure_report_is_incomplete_with_row_reasons(self) -> None:
        pts = _points(8, fail_at=(2,), cancel_at=(5,), pending_at=(7,))
        record_id = self._seed(points=pts, final_status="partial_failed")
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            report = self._get(client, f"/api/v1/sim-records/{record_id}/report")

        self.assertFalse(report["complete"])
        self.assertEqual(report["incompleteTitle"], "测量未完成")
        self.assertEqual(report["failedPoints"], 1)
        self.assertEqual(report["cancelledPoints"], 1)
        self.assertEqual(report["notMeasuredPoints"], 1)
        self.assertEqual(report["completedPoints"], 5)
        self.assertIn("部分测点失败", report["incompleteSummary"])
        self.assertIn("失败 1 点", report["incompleteSummary"])
        self.assertIn("取消 1 点", report["incompleteSummary"])
        self.assertIn("未测 1 点", report["incompleteSummary"])

        kinds = {issue["order"]: (issue["kind"], issue["kindLabel"]) for issue in report["issues"]}
        self.assertEqual(kinds, {3: ("failed", "失败"), 6: ("cancelled", "取消"), 8: ("not_measured", "未测")})
        reasons = {issue["order"]: issue["reason"] for issue in report["issues"]}
        self.assertIn("E-07", reasons[3])
        self.assertIn("用户取消", reasons[6])
        self.assertIn("未开始测量", reasons[8])

        rows = {row["order"]: row for row in report["rows"]}
        self.assertEqual(rows[3]["statusLabel"], "失败")
        self.assertEqual(rows[3]["qp"]["readingDb"], None)
        self.assertEqual(rows[3]["qp"]["verdict"], "failed")
        self.assertEqual(rows[3]["reason"], reasons[3])
        self.assertEqual(rows[6]["avg"]["verdict"], "cancelled")
        # 预扫判定描述的是预扫当时的选点结果（该点预扫合格），未测状态由终测列与状态列表达
        self.assertEqual(rows[8]["prescan"]["verdict"], "pass")
        self.assertEqual(rows[8]["statusLabel"], "未测")
        self.assertEqual(rows[8]["qp"]["verdict"], "not_measured")
        self.assertEqual(rows[8]["avg"]["verdict"], "not_measured")
        self.assertIn("E-07", rows[3]["reason"])

    # ---------- 6. 只选一种检波器：另一种「未选测」且不计失败 ----------

    def test_qp_only_report_marks_avg_as_not_selected(self) -> None:
        record_id = self._seed(detectors="qp", points=_points(3, detectors="qp"))
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            report = self._get(client, f"/api/v1/sim-records/{record_id}/report")

        self.assertEqual(report["detectorsLabel"], "仅 QP")
        self.assertTrue(report["complete"])
        self.assertEqual(report["failedPoints"], 0)
        self.assertEqual(report["issues"], [])
        for row in report["rows"]:
            self.assertTrue(row["qp"]["selected"])
            self.assertFalse(row["avg"]["selected"])
            self.assertEqual(row["avg"]["verdict"], "not_selected")
            self.assertEqual(row["avg"]["verdictLabel"], "未选测")
            self.assertIsNone(row["avg"]["readingDb"])
            self.assertTrue(row["qp"]["selected"])

    # ---------- 7. PDF：分页、重复表头、每页模拟标识 ----------

    @unittest.skipIf(_mupdf is None, "pymupdf 不可用，跳过 PDF 结构校验")
    def test_pdf_pagination_headers_and_watermark(self) -> None:
        pts = _points(80, fail_at=(3, 40), cancel_at=(17,))
        record_id = self._seed(points=pts, final_status="partial_failed")
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            report = self._get(client, f"/api/v1/sim-records/{record_id}/report")
            resp = client.get(f"/api/v1/sim-records/{record_id}/report.pdf")
            self.assertEqual(resp.status_code, 200, resp.text)
            self.assertEqual(resp.headers["content-type"], "application/pdf")
            self.assertIn("sim-report-", resp.headers["content-disposition"])
            payload = resp.content
        self.assertTrue(payload.startswith(b"%PDF"))

        doc = _mupdf.open(stream=payload, filetype="pdf")
        try:
            self.assertEqual(doc.page_count, report["pagination"]["pageCount"])
            self.assertGreater(doc.page_count, 1)
            for page_index in range(doc.page_count):
                text = doc[page_index].get_text()
                self.assertIn("模拟测试", text)
                self.assertIn("频率 MHz", text)
                self.assertIn(record_id, text)
                self.assertIn("未完成原因", text)
            joined = "".join(doc[i].get_text() for i in range(doc.page_count))
            self.assertIn("测量未完成", joined)
            self.assertIn("E-07", joined)
            pages = report["pagination"]["pages"]
            self.assertEqual([p["pageNo"] for p in pages], list(range(1, doc.page_count + 1)))
            self.assertEqual(pages[0]["firstOrder"], 1)
            self.assertEqual(pages[-1]["lastOrder"], 80)
            self.assertEqual(sum(p["rowCount"] for p in pages), 80)
            for prev, nxt in zip(pages, pages[1:]):
                self.assertEqual(nxt["firstOrder"], prev["lastOrder"] + 1)
        finally:
            doc.close()

    # ---------- 8. 不存在的记录 ----------

    def test_report_for_unknown_record_returns_404(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            for url in (
                "/api/v1/sim-records/sim_missing/report",
                "/api/v1/sim-records/sim_missing/report.pdf",
            ):
                resp = client.get(url)
                self.assertEqual(resp.status_code, 404, url)

    # ---------- 9. 缺中文字体时给出可操作错误 ----------

    def test_report_endpoints_return_503_when_font_is_missing(self) -> None:
        record_id = self._seed()
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client, mock.patch(
            "app.report_pdf.resolve_report_font", side_effect=_font_missing()
        ):
            for suffix in ("report", "report.pdf"):
                with self.subTest(suffix=suffix):
                    resp = client.get(f"/api/v1/sim-records/{record_id}/{suffix}")
                    self.assertEqual(resp.status_code, 503)
                    self.assertIn("AFROCE_PDF_FONT", resp.json()["detail"])


def _font_missing():
    from app.report_font import ReportFontMissingError

    return ReportFontMissingError("未找到可嵌入的中文 TrueType 字体，请安装中文字体或设置 AFROCE_PDF_FONT")


if __name__ == "__main__":
    unittest.main()
