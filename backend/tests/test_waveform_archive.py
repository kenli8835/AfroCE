from __future__ import annotations

import base64
from pathlib import Path
import shutil
import struct
import sys
import tempfile
import time
import unittest

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.archive_cipher import connect_database
from app.main import create_app  # noqa: E402
from app.schemas import FinalPointResult, SimRecordWrite  # noqa: E402
from app.sim_store import SimRecordStore  # noqa: E402


def _make_offline_b64(freq: list[float], pk: list[float], avg: list[float], qp: list[float]) -> str:
    n = len(freq)
    buf = bytearray(n * 4 * 8)
    for i in range(n):
        struct.pack_into("<d", buf, i * 8, freq[i])
        struct.pack_into("<d", buf, n * 8 + i * 8, pk[i])
        struct.pack_into("<d", buf, n * 16 + i * 8, avg[i])
        struct.pack_into("<d", buf, n * 24 + i * 8, qp[i])
    return base64.b64encode(bytes(buf)).decode("ascii")


def _sample_limit_spec() -> dict:
    return {
        "id": "cispr32_b",
        "name": "CISPR 32 / GB 9254.1 Class B",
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


def _sample_points() -> list[dict]:
    return [
        {
            "markerId": "mk-1",
            "rawIndex": 1,
            "freqHz": 500_000.0,
            "prescanDetector": "PK",
            "prescanReadingDb": 54.12,
            "prescanLimitDb": 56.0,
            "prescanMarginDb": 1.88,
            "prescanPass": True,
            "prescanPickMode": "nearest",
        },
        {
            "markerId": "mk-2",
            "rawIndex": 2,
            "freqHz": 5_000_000.0,
            "prescanDetector": "PK",
            "prescanReadingDb": 58.5,
            "prescanLimitDb": 56.0,
            "prescanMarginDb": -2.5,
            "prescanPass": False,
            "prescanPickMode": "range-min-margin",
        },
    ]


class TestWaveformArchive(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="ce-wf-test-"))
        self.db_path = self.tmp_dir / "sim_wf.sqlite3"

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

    def test_offline_waveform_snapshot_atomic_save_and_lazy_load(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        freq = [150_000.0, 500_000.0, 5_000_000.0, 30_000_000.0]
        pk = [55.1, 54.12, 58.5, 42.3]
        avg = [44.2, 43.0, 48.1, 31.0]
        qp = [float("nan"), 51.0, 55.2, float("nan")]
        b64 = _make_offline_b64(freq, pk, avg, qp)

        with TestClient(app) as client:
            res = client.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "offline",
                    "detectors": "qp_avg",
                    "points": _sample_points(),
                    "stepDelayMs": 5,
                    "prescanSnapshot": {
                        "pointCount": 4,
                        "totalPoints": 20000,
                        "prescanStatus": "paused",
                        "limitSpec": {"id": "cispr32_b", "labelA": "A", "labelB": "B", "segments": []},
                        "markers": [
                            {
                                "id": "mk-1",
                                "rawIndex": 1,
                                "freqHz": 500_000.0,
                                "detector": "PK",
                                "readingDb": 54.12,
                            }
                        ],
                        "traceB64": b64,
                    },
                },
            )
            self.assertEqual(res.status_code, 201)
            tid = res.json()["taskId"]
            self._wait_final(client, tid)

            save_body = {
                "idempotencyKey": f"idem-{tid}",
                "finalTaskId": tid,
                "eutProduct": "波形产品",
                "eutModel": "WF-1",
                "eutLine": "L1",
            }
            s1 = client.post("/api/v1/sim-records", json=save_body)
            self.assertEqual(s1.status_code, 201)
            rec = s1.json()["record"]
            self.assertTrue(rec["hasWaveform"])
            self.assertFalse(rec["waveformMeta"]["prescanComplete"])
            self.assertEqual(rec["waveformMeta"]["pointCount"], 4)

            # 重复保存返回原记录与原波形
            s2 = client.post("/api/v1/sim-records", json=save_body)
            self.assertEqual(s2.status_code, 200)
            self.assertTrue(s2.json()["duplicate"])
            self.assertEqual(s2.json()["record"]["recordId"], rec["recordId"])

            # 列表接口保持轻量（不含 traceB64）
            lst = client.get("/api/v1/sim-records").json()
            self.assertNotIn("traceB64", lst["records"][0])
            self.assertTrue(lst["records"][0]["hasWaveform"])

            # 懒加载波形接口精确还原原始数组
            wf = client.get(f"/api/v1/sim-records/{rec['recordId']}/waveform")
            self.assertEqual(wf.status_code, 200)
            wf_json = wf.json()
            self.assertEqual(wf_json["traceB64"], b64)
            self.assertFalse(wf_json["prescanComplete"])
            self.assertEqual(
                wf_json["markers"],
                [
                    {
                        "id": "mk-1",
                        "rawIndex": 1,
                        "freqHz": 500_000.0,
                        "detector": "PK",
                        "readingDb": 54.12,
                    }
                ],
            )

    def test_service_snapshot_freezes_at_final_start_even_if_prescan_grows(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            p_resp = client.post(
                "/api/v1/prescan/tasks",
                json={"batchSize": 400, "intervalMs": 30},
            )
            self.assertEqual(p_resp.status_code, 201)
            pid = p_resp.json()["taskId"]

            # 等到服务预扫至少确认 800 点但尚未达到 20,000 点
            deadline = time.monotonic() + 5.0
            pts_now = 0
            while time.monotonic() < deadline:
                st = client.get(f"/api/v1/prescan/tasks/{pid}").json()
                pts_now = st["receivedCount"]
                if pts_now >= 800:
                    break
                time.sleep(0.02)
            self.assertGreaterEqual(pts_now, 800)

            pts_resp = client.get(f"/api/v1/prescan/tasks/{pid}/points?fromIndex=0&limit=20").json()
            service_points = [
                {
                    "markerId": "mk-svc-1",
                    "rawIndex": 5,
                    "freqHz": pts_resp["freqHz"][5],
                    "prescanDetector": "PK",
                    "prescanReadingDb": pts_resp["pk"][5],
                    "prescanLimitDb": 66.0,
                    "prescanMarginDb": 66.0 - pts_resp["pk"][5],
                    "prescanPass": pts_resp["pk"][5] <= 66.0,
                    "prescanPickMode": "nearest",
                }
            ]

            f_resp = client.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "service",
                    "prescanTaskId": pid,
                    "detectors": "qp_avg",
                    "points": service_points,
                    "stepDelayMs": 5,
                    "prescanSnapshot": {
                        "pointCount": pts_now,
                        "totalPoints": 20000,
                        "prescanStatus": "running",
                        "limitSpec": _sample_limit_spec(),
                        "markers": [
                            {
                                "id": "mk-svc-1",
                                "rawIndex": 5,
                                "freqHz": pts_resp["freqHz"][5],
                                "detector": "PK",
                                "readingDb": pts_resp["pk"][5],
                            }
                        ],
                    },
                },
            )
            self.assertEqual(f_resp.status_code, 201)
            fid = f_resp.json()["taskId"]
            self._wait_final(client, fid)

            # 让服务预扫继续增长到远大于 pts_now
            time.sleep(0.25)
            later = client.get(f"/api/v1/prescan/tasks/{pid}").json()["receivedCount"]
            self.assertGreater(later, pts_now)

            save_resp = client.post(
                "/api/v1/sim-records",
                json={"idempotencyKey": f"idem-{fid}", "finalTaskId": fid},
            )
            self.assertEqual(save_resp.status_code, 201)
            rec = save_resp.json()["record"]
            self.assertEqual(rec["waveformMeta"]["pointCount"], pts_now)
            self.assertFalse(rec["waveformMeta"]["prescanComplete"])

            client.post(f"/api/v1/prescan/tasks/{pid}/stop")

    def test_legacy_record_without_waveform_compat_and_pdf(self) -> None:
        store = SimRecordStore(db_path=self.db_path)
        detail, dup = store.save_record(
            SimRecordWrite(
                idempotencyKey="legacy-no-wf",
                finalTaskId="final_legacy_001",
                sourceMode="offline",
                detectors="qp_avg",
                finalStatus="completed",
                eutProduct="旧阶段产品",
                eutModel="OLD-1",
                points=[
                    FinalPointResult(
                        markerId="mk-1",
                        rawIndex=10,
                        freqHz=500_000.0,
                        prescanDetector="PK",
                        prescanReadingDb=50.0,
                        status="completed",
                        qpDb=46.0,
                        qpLimitDb=56.0,
                        qpMarginDb=10.0,
                        qpPass=True,
                        avgDb=38.0,
                        avgLimitDb=46.0,
                        avgMarginDb=8.0,
                        avgPass=True,
                    )
                ],
                waveform=None,
            )
        )
        self.assertFalse(dup)
        self.assertFalse(detail.hasWaveform)

        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            wf_resp = client.get(f"/api/v1/sim-records/{detail.recordId}/waveform")
            self.assertEqual(wf_resp.status_code, 404)
            self.assertIn("未保存波形", wf_resp.json()["detail"])

            pdf_resp = client.get(f"/api/v1/sim-records/{detail.recordId}/report.pdf")
            self.assertEqual(pdf_resp.status_code, 200)
            self.assertTrue(pdf_resp.content.startswith(b"%PDF-"))

    def _assert_no_side_effects(self, app, client: TestClient) -> None:
        self.assertEqual(len(app.state.final_manager._tasks), 0)
        self.assertIsNone(app.state.final_manager._active_task_id)
        lst = client.get("/api/v1/sim-records").json()
        self.assertEqual(lst["total"], 0)

    def test_service_snapshot_validation_rejects_invalid_requests(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            p_resp = client.post("/api/v1/prescan/tasks", json={"batchSize": 400, "intervalMs": 30})
            self.assertEqual(p_resp.status_code, 201)
            pid = p_resp.json()["taskId"]

            deadline = time.monotonic() + 5.0
            pts_now = 0
            while time.monotonic() < deadline:
                st = client.get(f"/api/v1/prescan/tasks/{pid}").json()
                pts_now = st["receivedCount"]
                if pts_now >= 400:
                    break
                time.sleep(0.02)
            self.assertGreaterEqual(pts_now, 400)

            pts_resp = client.get(f"/api/v1/prescan/tasks/{pid}/points?fromIndex=0&limit=10").json()
            valid_points = [
                {
                    "markerId": "mk-1",
                    "rawIndex": 2,
                    "freqHz": pts_resp["freqHz"][2],
                    "prescanDetector": "PK",
                    "prescanReadingDb": pts_resp["pk"][2],
                }
            ]

            # 1. 服务模式缺 prescanTaskId -> 422
            r_missing_id = client.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "service",
                    "prescanTaskId": None,
                    "points": valid_points,
                    "prescanSnapshot": {
                        "pointCount": pts_now,
                        "totalPoints": 20000,
                        "prescanStatus": "running",
                        "limitSpec": _sample_limit_spec(),
                        "markers": [],
                    },
                },
            )
            self.assertGreaterEqual(r_missing_id.status_code, 400)
            self.assertLess(r_missing_id.status_code, 500)
            self._assert_no_side_effects(app, client)

            # 2. 服务模式 prescanTaskId 不存在 -> 404
            r_not_found = client.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "service",
                    "prescanTaskId": "task_nonexistent_999",
                    "points": valid_points,
                    "prescanSnapshot": {
                        "pointCount": 10,
                        "totalPoints": 20000,
                        "prescanStatus": "running",
                        "limitSpec": _sample_limit_spec(),
                        "markers": [],
                    },
                },
            )
            self.assertEqual(r_not_found.status_code, 404)
            self._assert_no_side_effects(app, client)

            # 3. 服务模式夹带离线 traceB64（含空串） -> 422
            fake_b64 = _make_offline_b64([150_000.0], [50.0], [40.0], [float("nan")])
            for smuggled in (fake_b64, ""):
                r_smuggle = client.post(
                    "/api/v1/final-tasks",
                    json={
                        "sourceMode": "service",
                        "prescanTaskId": pid,
                        "points": valid_points,
                        "prescanSnapshot": {
                            "pointCount": 10,
                            "totalPoints": 20000,
                            "prescanStatus": "running",
                            "limitSpec": _sample_limit_spec(),
                            "markers": [],
                            "traceB64": smuggled,
                        },
                    },
                )
                self.assertGreaterEqual(r_smuggle.status_code, 400)
                self.assertLess(r_smuggle.status_code, 500)
                self._assert_no_side_effects(app, client)

            # 4. 服务模式 pointCount 超过服务端已确认点数 -> 422
            st_latest = client.get(f"/api/v1/prescan/tasks/{pid}").json()
            client.post(f"/api/v1/prescan/tasks/{pid}/pause")
            st_paused = client.get(f"/api/v1/prescan/tasks/{pid}").json()
            if st_paused["receivedCount"] < 20000:
                r_over = client.post(
                    "/api/v1/final-tasks",
                    json={
                        "sourceMode": "service",
                        "prescanTaskId": pid,
                        "points": valid_points,
                        "prescanSnapshot": {
                            "pointCount": st_paused["receivedCount"] + 1,
                            "totalPoints": 20000,
                            "prescanStatus": "paused",
                            "limitSpec": _sample_limit_spec(),
                            "markers": [],
                        },
                    },
                )
                self.assertGreaterEqual(r_over.status_code, 400)
                self.assertLess(r_over.status_code, 500)
                self._assert_no_side_effects(app, client)
            client.post(f"/api/v1/prescan/tasks/{pid}/stop")

    def test_offline_snapshot_validation_negative_cases_and_completion_flag(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        freq = [150_000.0, 500_000.0, 5_000_000.0, 30_000_000.0]
        pk = [55.1, 54.12, 58.5, 42.3]
        avg = [44.2, 43.0, 48.1, 31.0]
        qp = [float("nan"), 51.0, 55.2, float("nan")]
        valid_b64 = _make_offline_b64(freq, pk, avg, qp)

        with TestClient(app) as client:
            bad_cases: list[dict] = [
                # 非法 Base64（不得返回 500）
                {
                    "points": _sample_points(),
                    "snap": {
                        "pointCount": 4,
                        "totalPoints": 4,
                        "prescanStatus": "completed",
                        "limitSpec": {},
                        "markers": [],
                        "traceB64": "!!!not-base64!!!",
                    },
                },
                # 字节长度不匹配
                {
                    "points": _sample_points(),
                    "snap": {
                        "pointCount": 3,
                        "totalPoints": 4,
                        "prescanStatus": "paused",
                        "limitSpec": {},
                        "markers": [],
                        "traceB64": valid_b64,
                    },
                },
                # pointCount == 0
                {
                    "points": _sample_points(),
                    "snap": {
                        "pointCount": 0,
                        "totalPoints": 4,
                        "prescanStatus": "idle",
                        "limitSpec": {},
                        "markers": [],
                        "traceB64": valid_b64,
                    },
                },
                # pointCount > totalPoints
                {
                    "points": _sample_points(),
                    "snap": {
                        "pointCount": 4,
                        "totalPoints": 2,
                        "prescanStatus": "completed",
                        "limitSpec": {},
                        "markers": [],
                        "traceB64": valid_b64,
                    },
                },
                # 频率包含 NaN / inf / <= 0
                {
                    "points": _sample_points(),
                    "snap": {
                        "pointCount": 4,
                        "totalPoints": 4,
                        "prescanStatus": "completed",
                        "limitSpec": {},
                        "markers": [],
                        "traceB64": _make_offline_b64([150_000.0, float("nan"), 5_000_000.0, 30_000_000.0], pk, avg, qp),
                    },
                },
                # 频率非严格递增（重复频点）
                {
                    "points": _sample_points(),
                    "snap": {
                        "pointCount": 4,
                        "totalPoints": 4,
                        "prescanStatus": "completed",
                        "limitSpec": {},
                        "markers": [],
                        "traceB64": _make_offline_b64([150_000.0, 500_000.0, 500_000.0, 30_000_000.0], pk, avg, qp),
                    },
                },
                # 读数通道含非法 +inf
                {
                    "points": _sample_points(),
                    "snap": {
                        "pointCount": 4,
                        "totalPoints": 4,
                        "prescanStatus": "completed",
                        "limitSpec": {},
                        "markers": [],
                        "traceB64": _make_offline_b64(freq, [55.1, 54.12, 58.5, float("inf")], avg, qp),
                    },
                },
                # 终测点 rawIndex 越界
                {
                    "points": [
                        {
                            "markerId": "mk-bad-idx",
                            "rawIndex": 99,
                            "freqHz": 500_000.0,
                            "prescanDetector": "PK",
                            "prescanReadingDb": 54.12,
                        }
                    ],
                    "snap": {
                        "pointCount": 4,
                        "totalPoints": 4,
                        "prescanStatus": "completed",
                        "limitSpec": {},
                        "markers": [],
                        "traceB64": valid_b64,
                    },
                },
                # 终测点频率与 rawIndex 不一致
                {
                    "points": [
                        {
                            "markerId": "mk-bad-freq",
                            "rawIndex": 1,
                            "freqHz": 600_000.0,
                            "prescanDetector": "PK",
                            "prescanReadingDb": 54.12,
                        }
                    ],
                    "snap": {
                        "pointCount": 4,
                        "totalPoints": 4,
                        "prescanStatus": "completed",
                        "limitSpec": {},
                        "markers": [],
                        "traceB64": valid_b64,
                    },
                },
                # 终测点指向 QP 缺失值(NaN)通道
                {
                    "points": [
                        {
                            "markerId": "mk-nan-qp",
                            "rawIndex": 0,
                            "freqHz": 150_000.0,
                            "prescanDetector": "QP",
                            "prescanReadingDb": 50.0,
                        }
                    ],
                    "snap": {
                        "pointCount": 4,
                        "totalPoints": 4,
                        "prescanStatus": "completed",
                        "limitSpec": {},
                        "markers": [],
                        "traceB64": valid_b64,
                    },
                },
                # snapshot markers 索引越界
                {
                    "points": _sample_points(),
                    "snap": {
                        "pointCount": 4,
                        "totalPoints": 4,
                        "prescanStatus": "completed",
                        "limitSpec": {},
                        "markers": [{"id": "mk-bad", "rawIndex": 4, "freqHz": 30_000_000.0}],
                        "traceB64": valid_b64,
                    },
                },
            ]

            for idx, case in enumerate(bad_cases):
                resp = client.post(
                    "/api/v1/final-tasks",
                    json={
                        "sourceMode": "offline",
                        "detectors": "qp_avg",
                        "points": case["points"],
                        "stepDelayMs": 1,
                        "prescanSnapshot": case["snap"],
                    },
                )
                self.assertGreaterEqual(resp.status_code, 400, msg=f"case #{idx} status={resp.status_code}")
                self.assertLess(resp.status_code, 500, msg=f"case #{idx} returned 5xx: {resp.text}")
                self._assert_no_side_effects(app, client)

            # 正例边界 1: pointCount < totalPoints 且 prescanStatus="completed" -> prescanComplete 仍为 False
            r_partial = client.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "offline",
                    "detectors": "qp_avg",
                    "points": _sample_points(),
                    "stepDelayMs": 1,
                    "prescanSnapshot": {
                        "pointCount": 4,
                        "totalPoints": 10,
                        "prescanStatus": "completed",
                        "limitSpec": _sample_limit_spec(),
                        "markers": [],
                        "traceB64": valid_b64,
                    },
                },
            )
            self.assertEqual(r_partial.status_code, 201)
            tid1 = r_partial.json()["taskId"]
            self._wait_final(client, tid1)
            s1 = client.post("/api/v1/sim-records", json={"idempotencyKey": f"k-{tid1}", "finalTaskId": tid1})
            self.assertEqual(s1.status_code, 201)
            self.assertFalse(s1.json()["record"]["waveformMeta"]["prescanComplete"])

            # 正例边界 2: pointCount == totalPoints 且 prescanStatus="completed" -> prescanComplete 为 True
            r_full = client.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "offline",
                    "detectors": "qp_avg",
                    "points": _sample_points(),
                    "stepDelayMs": 1,
                    "prescanSnapshot": {
                        "pointCount": 4,
                        "totalPoints": 4,
                        "prescanStatus": "completed",
                        "limitSpec": _sample_limit_spec(),
                        "markers": [],
                        "traceB64": valid_b64,
                    },
                },
            )
            self.assertEqual(r_full.status_code, 201)
            tid2 = r_full.json()["taskId"]
            self._wait_final(client, tid2)
            s2 = client.post("/api/v1/sim-records", json={"idempotencyKey": f"k-{tid2}", "finalTaskId": tid2})
            self.assertEqual(s2.status_code, 201)
            self.assertTrue(s2.json()["record"]["waveformMeta"]["prescanComplete"])

    def test_limit_spec_and_marker_type_validation_and_corrupted_db_recovery(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        freq = [150_000.0, 500_000.0, 5_000_000.0, 30_000_000.0]
        pk = [55.1, 54.12, 58.5, 42.3]
        avg = [44.2, 43.0, 48.1, 31.0]
        qp = [float("nan"), 51.0, 55.2, float("nan")]
        valid_b64 = _make_offline_b64(freq, pk, avg, qp)

        with TestClient(app) as client:
            bad_limit_or_marker_cases: list[tuple[dict, list[dict]]] = [
                # 复现 1: segments 含 null
                ({"segments": [None]}, []),
                # 缺 id / segments
                ({}, []),
                ({"id": "", "segments": []}, []),
                ({"id": "bad", "segments": "not-list"}, []),
                # 段内字段类型错误或 f1Hz < f0Hz 或非法 interp
                (
                    {
                        "id": "bad-seg",
                        "segments": [
                            {
                                "f0Hz": 500_000.0,
                                "f1Hz": 150_000.0,
                                "limitA0": 66.0,
                                "limitA1": 56.0,
                                "limitB0": 56.0,
                                "limitB1": 46.0,
                                "interp": "LOG",
                            }
                        ],
                    },
                    [],
                ),
                (
                    {
                        "id": "bad-interp",
                        "segments": [
                            {
                                "f0Hz": 150_000.0,
                                "f1Hz": 500_000.0,
                                "limitA0": 66.0,
                                "limitA1": 56.0,
                                "limitB0": 56.0,
                                "limitB1": 46.0,
                                "interp": "EXP",
                            }
                        ],
                    },
                    [],
                ),
                # 损坏的 curveA
                (
                    {
                        "id": "bad-curveA",
                        "segments": [],
                        "curveA": {"id": "a", "name": "A", "segments": [None]},
                    },
                    [],
                ),
                # 复现 2: marker detector 传数组（不得 500）
                (
                    _sample_limit_spec(),
                    [{"id": "mk-arr-det", "rawIndex": 1, "freqHz": 500_000.0, "detector": ["PK"], "readingDb": 54.12}],
                ),
                # marker detector 传对象
                (
                    _sample_limit_spec(),
                    [{"id": "mk-obj-det", "rawIndex": 1, "freqHz": 500_000.0, "detector": {"k": 1}, "readingDb": 54.12}],
                ),
                # marker id 传数组
                (
                    _sample_limit_spec(),
                    [{"id": ["mk-1"], "rawIndex": 1, "freqHz": 500_000.0, "detector": "PK", "readingDb": 54.12}],
                ),
            ]

            for idx, (limit_spec, mks) in enumerate(bad_limit_or_marker_cases):
                resp = client.post(
                    "/api/v1/final-tasks",
                    json={
                        "sourceMode": "offline",
                        "detectors": "qp_avg",
                        "points": _sample_points(),
                        "stepDelayMs": 1,
                        "prescanSnapshot": {
                            "pointCount": 4,
                            "totalPoints": 4,
                            "prescanStatus": "completed",
                            "limitSpec": limit_spec,
                            "markers": mks,
                            "traceB64": valid_b64,
                        },
                    },
                )
                self.assertEqual(resp.status_code, 422, msg=f"case #{idx} status={resp.status_code} body={resp.text}")
                self._assert_no_side_effects(app, client)

            # 正例: 同频阶跃 + curveA/curveB 合法快照正常入库与回读
            step_limit_spec = {
                "id": "custom_step",
                "name": "同频阶跃与独立 A/B",
                "labelA": "A (QP)",
                "labelB": "B (AVG)",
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
                        "f1Hz": 500_000.0,
                        "limitA0": 56.0,
                        "limitA1": 56.0,
                        "limitB0": 46.0,
                        "limitB1": 46.0,
                        "interp": "LOG",
                    },
                ],
                "curveA": {
                    "id": "ca",
                    "name": "Curve A",
                    "segments": [
                        {"f0Hz": 150_000.0, "f1Hz": 30_000_000.0, "val0": 60.0, "val1": 60.0, "interp": "LIN"}
                    ],
                },
                "curveB": None,
                "missingLimitA": False,
                "missingLimitB": True,
                "missingNotice": "仅限值 A",
            }
            ok_resp = client.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "offline",
                    "detectors": "qp_avg",
                    "points": _sample_points(),
                    "stepDelayMs": 1,
                    "prescanSnapshot": {
                        "pointCount": 4,
                        "totalPoints": 4,
                        "prescanStatus": "completed",
                        "limitSpec": step_limit_spec,
                        "markers": [
                            {"id": "mk-1", "rawIndex": 1, "freqHz": 500_000.0, "detector": "PK", "readingDb": 54.12}
                        ],
                        "traceB64": valid_b64,
                    },
                },
            )
            self.assertEqual(ok_resp.status_code, 201)
            ok_tid = ok_resp.json()["taskId"]
            self._wait_final(client, ok_tid)
            save_ok = client.post(
                "/api/v1/sim-records",
                json={"idempotencyKey": f"k-{ok_tid}", "finalTaskId": ok_tid},
            )
            self.assertEqual(save_ok.status_code, 201)
            ok_rec_id = save_ok.json()["record"]["recordId"]
            wf_ok = client.get(f"/api/v1/sim-records/{ok_rec_id}/waveform")
            self.assertEqual(wf_ok.status_code, 200)
            self.assertEqual(wf_ok.json()["limitSpec"]["id"], "custom_step")

            # 模拟历史库中已存在一条 limit_spec_json 损坏的记录：直接篡改该记录的 limit_spec_json
            with connect_database(self.db_path) as conn:
                conn.execute(
                    "UPDATE sim_record_waveforms SET limit_spec_json = ? WHERE record_id = ?",
                    ('{"segments":[null]}', ok_rec_id),
                )
                conn.commit()

            # 详情和 PDF 仍可用
            det_resp = client.get(f"/api/v1/sim-records/{ok_rec_id}")
            self.assertEqual(det_resp.status_code, 200)
            pdf_resp = client.get(f"/api/v1/sim-records/{ok_rec_id}/report.pdf")
            self.assertEqual(pdf_resp.status_code, 200)
            self.assertTrue(pdf_resp.content.startswith(b"%PDF-"))

            # 读取损坏波形返回 422 可读错误，且原记录未被默认限值覆盖
            wf_corrupt = client.get(f"/api/v1/sim-records/{ok_rec_id}/waveform")
            self.assertEqual(wf_corrupt.status_code, 422)
            self.assertIn("已损坏", wf_corrupt.json()["detail"])
            with connect_database(self.db_path) as conn:
                row = conn.execute(
                    "SELECT limit_spec_json FROM sim_record_waveforms WHERE record_id = ?",
                    (ok_rec_id,),
                ).fetchone()
                self.assertEqual(row[0], '{"segments":[null]}')
