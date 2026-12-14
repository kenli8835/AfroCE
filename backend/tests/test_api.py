from __future__ import annotations

import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.datasource import TOTAL_POINTS
from app.main import create_app


def _parse_sse_text(raw_text: str) -> list[tuple[str, int, dict]]:
    frames: list[tuple[str, int, dict]] = []
    for block in raw_text.strip().split("\n\n"):
        if not block.strip() or block.startswith(":"):
            continue
        ev_type = "message"
        ev_id = 0
        data_lines: list[str] = []
        for line in block.splitlines():
            if line.startswith("event:"):
                ev_type = line.split(":", 1)[1].strip()
            elif line.startswith("id:"):
                ev_id = int(line.split(":", 1)[1].strip())
            elif line.startswith("data:"):
                data_lines.append(line.split(":", 1)[1].strip())
        if data_lines:
            frames.append((ev_type, ev_id, json.loads("\n".join(data_lines))))
    return frames


class TestPrescanApi(unittest.TestCase):
    def test_health_openapi_and_task_not_found(self) -> None:
        app = create_app(simulation_enabled=True, dist_dir=Path("__nonexistent__"))
        with TestClient(app) as client:
            health = client.get("/api/v1/health")
            self.assertEqual(health.status_code, 200)
            self.assertEqual(health.json()["apiVersion"], "2.0")

            openapi = client.get("/openapi.json")
            self.assertEqual(openapi.status_code, 200)
            self.assertIn("/api/v1/prescan/tasks", openapi.json()["paths"])

            missing = client.get("/api/v1/prescan/tasks/missing_id")
            self.assertEqual(missing.status_code, 404)
            self.assertEqual(missing.json()["errorCode"], "TASK_NOT_FOUND")

    def test_sse_stream_cursor_recovery_and_points_isolation(self) -> None:
        app = create_app(simulation_enabled=True, dist_dir=Path("__nonexistent__"))
        with TestClient(app) as client:
            created = client.post(
                "/api/v1/prescan/tasks",
                json={"batchSize": 1000, "intervalMs": 0},
            )
            self.assertEqual(created.status_code, 201)
            task_id = created.json()["taskId"]

            # 第 1 段 SSE：只收 3 个事件就模拟断流
            with client.stream(
                "GET",
                f"/api/v1/prescan/tasks/{task_id}/events?simulate_drop_after=3",
            ) as resp:
                self.assertEqual(resp.status_code, 200)
                part1 = "".join(resp.iter_text())
            frames1 = _parse_sse_text(part1)
            self.assertEqual(len(frames1), 3)

            # 确认断点位置，从 from_index 游标补发剩余全部事件
            received_from_part1 = 0
            for ev_type, _ev_id, payload in frames1:
                if ev_type == "batch":
                    self.assertEqual(payload["startIndex"], received_from_part1)
                    received_from_part1 += payload["count"]

            # 等待任务彻底完成
            for _ in range(50):
                st = client.get(f"/api/v1/prescan/tasks/{task_id}").json()
                if st["status"] == "completed":
                    break
                time.sleep(0.01)

            with client.stream(
                "GET",
                f"/api/v1/prescan/tasks/{task_id}/events?from_index={received_from_part1}",
            ) as resp2:
                self.assertEqual(resp2.status_code, 200)
                part2 = "".join(resp2.iter_text())
            frames2 = _parse_sse_text(part2)
            self.assertTrue(any(ev == "terminal" and p["status"] == "completed" for ev, _, p in frames2))

            cursor = received_from_part1
            for ev_type, _ev_id, payload in frames2:
                if ev_type == "batch":
                    self.assertEqual(payload["startIndex"], cursor)
                    cursor += payload["count"]
            self.assertEqual(cursor, TOTAL_POINTS)

            # 验证 /points 返回完整 20,000 点
            pts = client.get(
                f"/api/v1/prescan/tasks/{task_id}/points?from_index=0&limit=20000"
            ).json()
            self.assertEqual(pts["count"], TOTAL_POINTS)
            self.assertEqual(pts["freqHz"][0], 150_000.0)
            self.assertEqual(pts["freqHz"][-1], 30_000_000.0)

    def test_points_never_leak_unreceived_data_and_static_dist_mount(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            dist_dir = Path(tmp)
            (dist_dir / "index.html").write_text("<html><body>OK_DIST</body></html>", encoding="utf-8")
            app = create_app(simulation_enabled=True, dist_dir=dist_dir)
            with TestClient(app) as client:
                home = client.get("/")
                self.assertEqual(home.status_code, 200)
                self.assertIn("OK_DIST", home.text)

                created = client.post(
                    "/api/v1/prescan/tasks",
                    json={"batchSize": 200, "intervalMs": 20},
                )
                self.assertEqual(created.status_code, 201)
                tid = created.json()["taskId"]
                time.sleep(0.05)
                paused = client.post(f"/api/v1/prescan/tasks/{tid}/pause").json()
                rec = paused["receivedCount"]
                self.assertLess(rec, TOTAL_POINTS)

                pts = client.get(
                    f"/api/v1/prescan/tasks/{tid}/points?from_index={rec}&limit=100"
                ).json()
                self.assertEqual(pts["count"], 0)
                self.assertEqual(pts["freqHz"], [])

                client.post(f"/api/v1/prescan/tasks/{tid}/stop")


if __name__ == "__main__":
    unittest.main()
