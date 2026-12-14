from __future__ import annotations

import asyncio
import json
import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.datasource import TOTAL_POINTS
from app.schemas import CreateTaskRequest
from app.task_manager import (
    ActiveTaskConflictError,
    PrescanTaskManager,
    TaskNotFoundError,
)


class TestPrescanTaskManager(unittest.IsolatedAsyncioTestCase):
    async def test_full_run_with_uneven_tail_batch(self) -> None:
        mgr = PrescanTaskManager()
        try:
            task = await mgr.create_task(CreateTaskRequest(batchSize=777, intervalMs=0))
            while True:
                st = await mgr.get_status(task.taskId)
                if st.status == "completed":
                    break
                await asyncio.sleep(0.01)

            self.assertEqual(st.receivedCount, TOTAL_POINTS)
            pts = mgr.get_points(task.taskId, from_index=0, limit=TOTAL_POINTS)
            self.assertEqual(pts.count, TOTAL_POINTS)
            self.assertEqual(pts.freqHz[0], 150_000.0)
            self.assertEqual(pts.freqHz[-1], 30_000_000.0)
        finally:
            await mgr.shutdown()

    async def test_pause_resume_and_single_active_conflict(self) -> None:
        mgr = PrescanTaskManager()
        try:
            task = await mgr.create_task(CreateTaskRequest(batchSize=500, intervalMs=5))
            await asyncio.sleep(0.04)

            paused = await mgr.pause_task(task.taskId)
            self.assertEqual(paused.status, "paused")
            paused_count = paused.receivedCount
            self.assertGreater(paused_count, 0)
            self.assertLess(paused_count, TOTAL_POINTS)

            # 暂停期间并发建新任务应被拒绝
            with self.assertRaises(ActiveTaskConflictError):
                await mgr.create_task(CreateTaskRequest(batchSize=500, intervalMs=0))

            await asyncio.sleep(0.03)
            still_paused = await mgr.get_status(task.taskId)
            self.assertEqual(still_paused.receivedCount, paused_count)

            resumed = await mgr.resume_task(task.taskId)
            self.assertEqual(resumed.status, "running")

            while True:
                st = await mgr.get_status(task.taskId)
                if st.status == "completed":
                    break
                await asyncio.sleep(0.01)

            self.assertEqual(st.receivedCount, TOTAL_POINTS)
            # 校验事件流中批次索引严格连续无重号无漏点
            raw_task = mgr._get_task_or_raise(task.taskId)
            batch_events = [
                json.loads(ev.data_json)
                for ev in raw_task.events
                if ev.event_type == "batch"
            ]
            cursor = 0
            for bev in batch_events:
                self.assertEqual(bev["startIndex"], cursor)
                cursor += bev["count"]
            self.assertEqual(cursor, TOTAL_POINTS)
        finally:
            await mgr.shutdown()

    async def test_stop_preserves_received_points_and_fail_terminal(self) -> None:
        mgr = PrescanTaskManager()
        try:
            t1 = await mgr.create_task(CreateTaskRequest(batchSize=400, intervalMs=10))
            await asyncio.sleep(0.045)
            stopped = await mgr.stop_task(t1.taskId)
            self.assertEqual(stopped.status, "stopped")
            self.assertGreater(stopped.receivedCount, 0)
            self.assertLess(stopped.receivedCount, TOTAL_POINTS)

            # stop 后可以创建新任务且注入故障终态
            t2 = await mgr.create_task(
                CreateTaskRequest(batchSize=500, intervalMs=0, failAtPoint=2300)
            )
            while True:
                st2 = await mgr.get_status(t2.taskId)
                if st2.status in ("completed", "stopped", "failed"):
                    break
                await asyncio.sleep(0.01)

            self.assertEqual(st2.status, "failed")
            self.assertEqual(st2.receivedCount, 2300)
            self.assertEqual(st2.errorCode, "SIMULATED_ACQUISITION_ERROR")

            with self.assertRaises(TaskNotFoundError):
                await mgr.get_status("nonexistent_task")
        finally:
            await mgr.shutdown()


if __name__ == "__main__":
    unittest.main()
