from __future__ import annotations

import asyncio
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import time
import unittest

from fastapi.testclient import TestClient
import httpx

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.archive_cipher import connect_database
from app.final_manager import build_sim_record_write  # noqa: E402
from app.main import create_app  # noqa: E402
from app.schemas import FinalTaskSnapshot, SaveSimRecordRequest, SimRecordWrite  # noqa: E402
from app.sim_store import SimRecordStore  # noqa: E402


def _points() -> list[dict]:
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


class TestFinalSaveAuthority(unittest.TestCase):
    """保存接口必须以服务端终测快照为准，且一个终测任务只落一条记录。"""

    def setUp(self) -> None:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="ce-final-save-"))
        self.db_path = self.tmp_dir / "sim_authority.sqlite3"

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    # ---------- helpers ----------

    def _wait_terminal(self, client: TestClient, task_id: str) -> dict:
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            resp = client.get(f"/api/v1/final-tasks/{task_id}")
            self.assertEqual(resp.status_code, 200)
            body = resp.json()
            if body["status"] != "running":
                return body
            time.sleep(0.02)
        self.fail(f"Final task {task_id} did not finish in time")

    def _create_task(self, client: TestClient, **overrides) -> str:
        payload = {
            "sourceMode": "offline",
            "detectors": "qp_avg",
            "points": _points(),
            "stepDelayMs": 3,
        }
        payload.update(overrides)
        resp = client.post("/api/v1/final-tasks", json=payload)
        self.assertEqual(resp.status_code, 201, resp.text)
        return resp.json()["taskId"]

    def _completed_task(self, client: TestClient, **overrides) -> dict:
        task_id = self._create_task(client, **overrides)
        done = self._wait_terminal(client, task_id)
        self.assertEqual(done["status"], "completed")
        return done

    def _save_payload(self, task_id: str, key: str, **overrides) -> dict:
        payload = {
            "idempotencyKey": key,
            "finalTaskId": task_id,
            "eutProduct": "测试电源",
            "eutModel": "PS-100",
            "eutLine": "L1",
            "eutNote": "阶段六保存权威性",
        }
        payload.update(overrides)
        return payload

    def _row_count(self) -> int:
        conn = connect_database(str(self.db_path))
        try:
            return int(conn.execute("SELECT COUNT(*) FROM sim_records").fetchone()[0])
        finally:
            conn.close()

    # ---------- 1. 不存在的终测任务 ----------

    def test_save_rejects_unknown_final_task(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            resp = client.post(
                "/api/v1/sim-records",
                json=self._save_payload(
                    "final_does_not_exist",
                    "idem-ghost",
                    sourceMode="service",
                    prescanTaskId="task_fake",
                    detectors="qp_avg",
                    finalStatus="completed",
                    limitAName="伪造限值 A",
                    limitBName="伪造限值 B",
                    points=[{**_points()[0], "status": "completed", "qpDb": 999.0}],
                ),
            )
            self.assertEqual(resp.status_code, 404)
            self.assertEqual(resp.json()["errorCode"], "TASK_NOT_FOUND")
        self.assertEqual(self._row_count(), 0)

    # ---------- 2. 运行中的终测任务 ----------

    def test_save_rejects_running_task(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            task_id = self._create_task(client, stepDelayMs=250)
            try:
                resp = client.post(
                    "/api/v1/sim-records",
                    json=self._save_payload(
                        task_id,
                        f"idem-{task_id}",
                        points=[{**_points()[0], "status": "completed", "qpDb": 40.0}],
                    ),
                )
                self.assertEqual(resp.status_code, 409)
                self.assertEqual(resp.json()["errorCode"], "FINAL_TASK_NOT_FINISHED")
                self.assertIn("尚未结束", resp.json()["detail"])
            finally:
                client.post(f"/api/v1/final-tasks/{task_id}/cancel")
        self.assertEqual(self._row_count(), 0)

    # ---------- 3. 客户端篡改的读数/来源/限值被忽略 ----------

    def test_client_tampering_is_ignored(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            done = self._completed_task(client)
            task_id = done["taskId"]
            server_rows = {r["markerId"]: r for r in done["results"]}

            tampered_points = []
            for row in done["results"]:
                tampered = dict(row)
                tampered["status"] = "failed"
                tampered["qpDb"] = 999.0
                tampered["avgDb"] = 888.0
                tampered["qpLimitDb"] = 1.0
                tampered["qpPass"] = True
                tampered["error"] = "客户端伪造"
                tampered_points.append(tampered)

            resp = client.post(
                "/api/v1/sim-records",
                json=self._save_payload(
                    task_id,
                    f"idem-{task_id}",
                    sourceMode="service",
                    prescanTaskId="task_fake",
                    detectors="qp",
                    finalStatus="failed",
                    limitAName="伪造限值 A",
                    limitBName="伪造限值 B",
                    points=tampered_points,
                ),
            )
            self.assertEqual(resp.status_code, 201, resp.text)
            self.assertFalse(resp.json()["duplicate"])
            record = resp.json()["record"]

            self.assertTrue(record["isSimulated"])
            self.assertEqual(record["sourceMode"], "offline")
            self.assertIsNone(record["prescanTaskId"])
            self.assertEqual(record["detectors"], "qp_avg")
            self.assertEqual(record["finalStatus"], "completed")
            self.assertEqual(record["limitAName"], done["limitAName"])
            self.assertEqual(record["limitBName"], done["limitBName"])
            self.assertEqual(record["totalPoints"], 3)
            self.assertEqual(record["completedPoints"], 3)
            self.assertEqual(record["failedPoints"], 0)
            self.assertEqual(record["eutProduct"], "测试电源")
            self.assertEqual(record["eutNote"], "阶段六保存权威性")

            for saved in record["points"]:
                server = server_rows[saved["markerId"]]
                self.assertEqual(saved["status"], "completed")
                self.assertIsNone(saved["error"])
                self.assertEqual(saved["qpDb"], server["qpDb"])
                self.assertEqual(saved["avgDb"], server["avgDb"])
                self.assertEqual(saved["qpLimitDb"], server["qpLimitDb"])
                self.assertEqual(saved["qpMarginDb"], server["qpMarginDb"])
                self.assertNotEqual(saved["qpDb"], 999.0)

        conn = connect_database(str(self.db_path))
        try:
            flags = conn.execute(
                "SELECT COUNT(*), MIN(is_simulated), MAX(is_simulated) FROM sim_records"
            ).fetchone()
            point_flags = conn.execute(
                "SELECT MIN(is_simulated), MAX(is_simulated) FROM sim_record_points"
            ).fetchone()
        finally:
            conn.close()
        self.assertEqual(tuple(flags), (1, 1, 1))
        self.assertEqual(tuple(point_flags), (1, 1))

    # ---------- 4. 同一任务不同幂等键 ----------

    def test_same_idempotency_key_cannot_return_another_task_record(self) -> None:
        with TestClient(create_app(simulation_enabled=True, db_path=self.db_path)) as client:
            first_id = self._completed_task(client)["taskId"]
            second_id = self._completed_task(client)["taskId"]
            first = client.post("/api/v1/sim-records", json=self._save_payload(first_id, "shared"))
            self.assertEqual(first.status_code, 201)

            conflict = client.post("/api/v1/sim-records", json=self._save_payload(second_id, "shared"))
            self.assertEqual(conflict.status_code, 409)
            self.assertEqual(conflict.json()["errorCode"], "IDEMPOTENCY_KEY_CONFLICT")
            self.assertEqual(self._row_count(), 1)

            retry = client.post("/api/v1/sim-records", json=self._save_payload(second_id, "second"))
            self.assertEqual(retry.status_code, 201)
            self.assertEqual(retry.json()["record"]["finalTaskId"], second_id)
            self.assertEqual(self._row_count(), 2)

    def test_one_record_per_task_across_idempotency_keys(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            done = self._completed_task(client)
            task_id = done["taskId"]
            first = client.post("/api/v1/sim-records", json=self._save_payload(task_id, "key-A"))
            self.assertEqual(first.status_code, 201)
            self.assertFalse(first.json()["duplicate"])
            record_id = first.json()["record"]["recordId"]

            second = client.post("/api/v1/sim-records", json=self._save_payload(task_id, "key-B"))
            self.assertEqual(second.status_code, 200)
            self.assertTrue(second.json()["duplicate"])
            self.assertEqual(second.json()["record"]["recordId"], record_id)

            listing = client.get("/api/v1/sim-records").json()["records"]
            self.assertEqual(len(listing), 1)
            self.assertEqual(listing[0]["finalTaskId"], task_id)
        self.assertEqual(self._row_count(), 1)

    # ---------- 5. 并发保存 ----------

    def test_concurrent_http_saves_collapse_to_one_record(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)

        async def run() -> tuple[list[int], set[str], dict]:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://ce.local") as ac:
                created = await ac.post(
                    "/api/v1/final-tasks",
                    json={
                        "sourceMode": "service",
                        "prescanTaskId": "task_conc",
                        "detectors": "qp_avg",
                        "points": _points(),
                        "stepDelayMs": 1,
                    },
                )
                self.assertEqual(created.status_code, 201)
                task_id = created.json()["taskId"]
                for _ in range(250):
                    snap = (await ac.get(f"/api/v1/final-tasks/{task_id}")).json()
                    if snap["status"] != "running":
                        break
                    await asyncio.sleep(0.01)
                self.assertEqual(snap["status"], "completed")

                async def save(idx: int):
                    return await ac.post(
                        "/api/v1/sim-records",
                        json={
                            "idempotencyKey": f"conc-{idx}",
                            "finalTaskId": task_id,
                            "eutProduct": "并发",
                            "eutModel": "C-1",
                            "eutLine": "L1",
                            "eutNote": "并发保存",
                        },
                    )

                responses = await asyncio.gather(*[save(i) for i in range(5)])
                return (
                    [r.status_code for r in responses],
                    {r.json()["record"]["recordId"] for r in responses},
                    responses[0].json(),
                )

        statuses, record_ids, body = asyncio.run(run())
        self.assertTrue(all(code in (200, 201) for code in statuses), statuses)
        self.assertEqual(len(record_ids), 1)
        self.assertEqual(body["record"]["sourceMode"], "service")
        self.assertEqual(body["record"]["prescanTaskId"], "task_conc")
        self.assertEqual(self._row_count(), 1)

    def test_thread_concurrent_store_saves_collapse_to_one_record(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            done = self._completed_task(client, sourceMode="service", prescanTaskId="task_thread")
            task_id = done["taskId"]
            snapshot = FinalTaskSnapshot.model_validate(
                client.get(f"/api/v1/final-tasks/{task_id}").json()
            )

        stores = [SimRecordStore(db_path=self.db_path) for _ in range(2)]
        record_ids: list[str] = []
        duplicates: list[bool] = []
        errors: list[BaseException] = []
        lock = threading.Lock()

        def worker(store: SimRecordStore, key: str) -> None:
            try:
                write = build_sim_record_write(
                    snapshot,
                    SaveSimRecordRequest(idempotencyKey=key, finalTaskId=task_id),
                )
                detail, duplicate = store.save_record(write)
                with lock:
                    record_ids.append(detail.recordId)
                    duplicates.append(duplicate)
            except BaseException as exc:  # noqa: BLE001 - 收集后统一断言
                with lock:
                    errors.append(exc)

        threads = [
            threading.Thread(target=worker, args=(stores[i % len(stores)], f"thread-{i}"))
            for i in range(8)
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10.0)

        self.assertEqual(errors, [])
        self.assertEqual(len(record_ids), 8)
        self.assertEqual(len(set(record_ids)), 1)
        self.assertEqual(duplicates.count(False), 1)
        self.assertEqual(self._row_count(), 1)

    # ---------- 6. 写入成功但响应丢失，重启后重试 ----------

    def test_retry_after_lost_response_and_restart(self) -> None:
        app1 = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app1) as client1:
            done = self._completed_task(client1, sourceMode="service", prescanTaskId="task_retry")
            task_id = done["taskId"]
            first = client1.post("/api/v1/sim-records", json=self._save_payload(task_id, "retry-key"))
            self.assertEqual(first.status_code, 201)
            record_id = first.json()["record"]["recordId"]
        # 客户端没收到 201：服务重启后分别用原键与新键重试，都必须回到同一条记录。
        app2 = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app2) as client2:
            again_same_key = client2.post(
                "/api/v1/sim-records", json=self._save_payload(task_id, "retry-key")
            )
            self.assertEqual(again_same_key.status_code, 200)
            self.assertTrue(again_same_key.json()["duplicate"])
            self.assertEqual(again_same_key.json()["record"]["recordId"], record_id)

            again_new_key = client2.post(
                "/api/v1/sim-records", json=self._save_payload(task_id, "retry-key-2")
            )
            self.assertEqual(again_new_key.status_code, 200)
            self.assertTrue(again_new_key.json()["duplicate"])
            self.assertEqual(again_new_key.json()["record"]["recordId"], record_id)
            self.assertEqual(again_new_key.json()["record"]["sourceMode"], "service")
            self.assertEqual(again_new_key.json()["record"]["prescanTaskId"], "task_retry")
        self.assertEqual(self._row_count(), 1)

    # ---------- 7. 没有成功测点的任务 ----------

    def test_task_without_completed_points_is_rejected(self) -> None:
        app = create_app(simulation_enabled=True, db_path=self.db_path)
        with TestClient(app) as client:
            task_id = self._create_task(client, failIndices=[0, 1, 2])
            done = self._wait_terminal(client, task_id)
            self.assertEqual(done["status"], "failed")
            self.assertEqual(done["completedPoints"], 0)

            resp = client.post("/api/v1/sim-records", json=self._save_payload(task_id, "no-success"))
            self.assertEqual(resp.status_code, 409)
            self.assertEqual(resp.json()["errorCode"], "FINAL_TASK_NO_SUCCESS")

            # 取消的任务同样没有成功测点
            cancel_id = self._create_task(client, stepDelayMs=200)
            cancelled = client.post(f"/api/v1/final-tasks/{cancel_id}/cancel").json()
            self.assertEqual(cancelled["status"], "cancelled")
            resp2 = client.post(
                "/api/v1/sim-records", json=self._save_payload(cancel_id, "cancelled")
            )
            self.assertEqual(resp2.status_code, 409)
            self.assertEqual(resp2.json()["errorCode"], "FINAL_TASK_NO_SUCCESS")
        self.assertEqual(self._row_count(), 0)

    # ---------- 8. 旧库存在同任务多条历史记录时不得阻塞启动 ----------

    def test_legacy_duplicate_rows_do_not_block_startup(self) -> None:
        SimRecordStore(db_path=self.db_path)
        conn = connect_database(str(self.db_path))
        try:
            conn.execute("DROP INDEX IF EXISTS ux_sim_records_final_task")
            for idx in range(2):
                conn.execute(
                    "INSERT INTO sim_records (record_id, idempotency_key, is_simulated, "
                    "mode_label, source_mode, prescan_task_id, final_task_id, detectors, "
                    "final_status, eut_product, eut_model, eut_line, eut_note, "
                    "limit_a_name, limit_b_name, total_points, completed_points, "
                    "failed_points, created_at) "
                    "VALUES (?, ?, 1, '模拟', 'offline', NULL, 'final_legacy', 'qp_avg', "
                    "'completed', '', '', 'L1', '', '', '', 1, 1, 0, ?)",
                    (f"sim_legacy_{idx}", f"legacy-key-{idx}", f"2026-11-0{idx + 1}T00:00:00+08:00"),
                )
            conn.commit()
        finally:
            conn.close()

        store = SimRecordStore(db_path=self.db_path)  # 不能抛异常
        found = store.find_by_final_task("final_legacy")
        self.assertIsNotNone(found)
        self.assertEqual(found.recordId, "sim_legacy_0")

        detail, duplicate = store.save_record(
            SimRecordWrite(
                idempotencyKey="legacy-new-key",
                finalTaskId="final_legacy",
                sourceMode="offline",
                prescanTaskId=None,
                detectors="qp_avg",
                finalStatus="completed",
                limitAName="限值 A (QP/PK)",
                limitBName="限值 B (AVG)",
                points=[],
            )
        )
        self.assertTrue(duplicate)
        self.assertEqual(detail.recordId, "sim_legacy_0")
        self.assertEqual(self._row_count(), 2)  # 历史行原样保留


if __name__ == "__main__":
    unittest.main()
