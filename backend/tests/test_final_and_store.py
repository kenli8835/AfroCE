from __future__ import annotations

from contextlib import closing
from pathlib import Path
import shutil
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
from app.sim_store import SimRecordStore  # noqa: E402


def _sample_points() -> list[dict]:
    return [
        {
            "markerId": "mk-1",
            "rawIndex": 100,
            "freqHz": 195_000.0,
            "prescanDetector": "PK",
            "prescanReadingDb": 63.36,
            "prescanLimitDb": 63.82,
            "prescanMarginDb": 0.46,
            "prescanPass": True,
            "prescanPickMode": "nearest",
        },
        {
            "markerId": "mk-2",
            "rawIndex": 5000,
            "freqHz": 5_000_000.0,
            "prescanDetector": "PK",
            "prescanReadingDb": 58.2,
            "prescanLimitDb": 56.0,
            "prescanMarginDb": -2.2,
            "prescanPass": False,
            "prescanPickMode": "range-min-margin",
        },
        {
            "markerId": "mk-3",
            "rawIndex": 12000,
            "freqHz": 13_560_000.0,
            "prescanDetector": "AVG",
            "prescanReadingDb": 47.5,
            "prescanLimitDb": 50.0,
            "prescanMarginDb": 2.5,
            "prescanPass": True,
            "prescanPickMode": "nearest",
        },
    ]


class TestFinalAndSimStore(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="ce-final-test-"))
        self.db_path = self.tmp_dir / "sim_test.sqlite3"

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _wait_terminal(self, client: TestClient, task_id: str) -> dict:
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            resp = client.get(f"/api/v1/final-tasks/{task_id}")
            self.assertEqual(resp.status_code, 200)
            body = resp.json()
            if body["status"] != "running":
                return body
            time.sleep(0.03)
        self.fail(f"Final task {task_id} did not finish in time")

    def test_full_final_preserves_prescan_and_persists_across_restart(self) -> None:
        app1 = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app1) as client1:
            create_resp = client1.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "offline",
                    "detectors": "qp_avg",
                    "points": _sample_points(),
                    "stepDelayMs": 5,
                },
            )
            self.assertEqual(create_resp.status_code, 201)
            task_id = create_resp.json()["taskId"]
            self.assertTrue(create_resp.json()["isSimulated"])

            done = self._wait_terminal(client1, task_id)
            self.assertEqual(done["status"], "completed")
            self.assertEqual(done["completedPoints"], 3)
            self.assertEqual(done["failedPoints"], 0)
            # 5 MHz 阶跃取较低值 (56 / 46)
            pt_5m = done["results"][1]
            self.assertEqual(pt_5m["prescanReadingDb"], 58.2)
            self.assertEqual(pt_5m["qpLimitDb"], 56.0)
            self.assertEqual(pt_5m["avgLimitDb"], 46.0)

            save_payload = {
                "idempotencyKey": f"idem-{task_id}",
                "sourceMode": "offline",
                "finalTaskId": task_id,
                "detectors": "qp_avg",
                "finalStatus": done["status"],
                "eutProduct": "测试电源",
                "eutModel": "PS-100",
                "eutLine": "L1",
                "eutNote": "模拟终测验证",
                "limitAName": "CISPR 32 Class B (QP)",
                "limitBName": "CISPR 32 Class B (AVG)",
                "points": done["results"],
            }
            s1 = client1.post("/api/v1/sim-records", json=save_payload)
            self.assertEqual(s1.status_code, 201)
            self.assertFalse(s1.json()["duplicate"])
            rec_id = s1.json()["record"]["recordId"]

            # 重复保存幂等去重
            s2 = client1.post("/api/v1/sim-records", json=save_payload)
            self.assertEqual(s2.status_code, 200)
            self.assertTrue(s2.json()["duplicate"])
            self.assertEqual(s2.json()["record"]["recordId"], rec_id)

        # 模拟服务重启，新建应用实例读取同一 SQLite 文件
        app2 = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app2) as client2:
            lst = client2.get("/api/v1/sim-records")
            self.assertEqual(lst.status_code, 200)
            records = lst.json()["records"]
            self.assertEqual(len(records), 1)
            self.assertTrue(records[0]["isSimulated"])
            self.assertEqual(records[0]["recordId"], rec_id)

            detail = client2.get(f"/api/v1/sim-records/{rec_id}")
            self.assertEqual(detail.status_code, 200)
            self.assertEqual(len(detail.json()["points"]), 3)
            self.assertEqual(detail.json()["points"][1]["prescanReadingDb"], 58.2)

    def test_partial_failure_cancel_and_archive_readonly_guard(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            # 部分点失败
            r_fail = client.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "service",
                    "prescanTaskId": "task_demo",
                    "detectors": "qp_avg",
                    "points": _sample_points(),
                    "failIndices": [1],
                    "stepDelayMs": 5,
                },
            )
            self.assertEqual(r_fail.status_code, 201)
            done = self._wait_terminal(client, r_fail.json()["taskId"])
            self.assertEqual(done["status"], "partial_failed")
            self.assertEqual(done["completedPoints"], 2)
            self.assertEqual(done["failedPoints"], 1)
            self.assertEqual(done["results"][1]["status"], "failed")
            self.assertIn("超时", done["results"][1]["error"])

            # 取消终测
            r_cancel_start = client.post(
                "/api/v1/final-tasks",
                json={
                    "sourceMode": "offline",
                    "detectors": "qp_avg",
                    "points": _sample_points(),
                    "stepDelayMs": 150,
                },
            )
            self.assertEqual(r_cancel_start.status_code, 201)
            cid = r_cancel_start.json()["taskId"]
            time.sleep(0.05)
            r_cancelled = client.post(f"/api/v1/final-tasks/{cid}/cancel")
            self.assertEqual(r_cancelled.status_code, 200)
            self.assertEqual(r_cancelled.json()["status"], "cancelled")

            # 正式客户档案只读守卫 (403)
            r_arc_final = client.post(
                "/api/v1/final-tasks",
                json={"sourceMode": "archive", "detectors": "qp_avg", "points": _sample_points()},
            )
            self.assertEqual(r_arc_final.status_code, 403)
            r_arc_save = client.post(
                "/api/v1/sim-records",
                json={
                    "idempotencyKey": "arc-1",
                    "sourceMode": "archive",
                    "finalTaskId": "final_arc",
                    "detectors": "qp_avg",
                    "finalStatus": "completed",
                    "points": done["results"],
                },
            )
            self.assertEqual(r_arc_save.status_code, 403)

    def test_store_direct_roundtrip(self) -> None:
        store = SimRecordStore(db_path=self.db_path)
        self.assertEqual(store.list_records(), [])

    def test_monthly_archive_appends_recovers_and_rolls_back_conflict(self) -> None:
        saved = []
        with TestClient(create_app(simulation_enabled=True, db_path=self.db_path)) as client:
            for sequence in range(2):
                start = client.post("/api/v1/final-tasks", json={
                    "sourceMode": "offline", "detectors": "qp_avg",
                    "points": _sample_points(), "stepDelayMs": 5,
                })
                self.assertEqual(start.status_code, 201)
                task_id = start.json()["taskId"]
                self._wait_terminal(client, task_id)
                result = client.post("/api/v1/sim-records", json={
                    "finalTaskId": task_id, "idempotencyKey": f"monthly-{sequence}", "eutCustomer": "同月客户",
                })
                self.assertEqual(result.status_code, 201, result.text)
                saved.append(result.json())

        monthly = Path(saved[0]["classifiedPath"])
        self.assertEqual(monthly, Path(saved[1]["classifiedPath"]))
        self.assertEqual(list(monthly.parent.iterdir()), [monthly])
        portable = monthly.read_bytes()
        damaged = self.tmp_dir / "damaged.db"
        damaged.write_bytes(portable)
        with closing(connect_database(damaged)) as conn, conn:
            conn.execute("UPDATE sim_records SET created_at = '2001-09-01T12:00:00+08:00' "
                         "WHERE record_id = (SELECT MAX(record_id) FROM sim_records)")

        clean = self.tmp_dir / "recovery" / "sim.sqlite3"
        with TestClient(create_app(simulation_enabled=True, db_path=clean)) as client:
            url = "/api/v1/sim-records/monthly-archive"
            invalid = client.post(url, content=damaged.read_bytes())
            self.assertEqual(invalid.status_code, 422, invalid.text)
            self.assertEqual(client.get("/api/v1/sim-records").json()["total"], 0)
            self.assertFalse(list(clean.parent.glob("模拟测试档案/*/*/*/*.db")))
            restored = client.post(url, content=portable)
            self.assertEqual(restored.status_code, 200, restored.text)
            self.assertEqual(restored.json()["imported"], 2)
            self.assertEqual(client.post(url, content=portable).json()["skipped"], 2)
            self.assertEqual(client.get("/api/v1/sim-records").json()["total"], 2)
        self.assertEqual(monthly.read_bytes(), portable)
