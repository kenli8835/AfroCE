from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

FRONTEND_V2 = Path(__file__).resolve().parents[2]
for p in (FRONTEND_V2, FRONTEND_V2 / "backend"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from app.main import create_app
from app.sim_store import SimRecordStore
from desktop_exe import launcher


class TestWorkbenchPersistence(unittest.TestCase):
    def test_workbench_config_persists_receiver_limits_factors_and_ui_across_restart(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "workbench.sqlite3"
            app1 = create_app(dist_dir=Path("__nonexistent__"), db_path=db_path, simulation_enabled=True)
            with TestClient(app1) as client1:
                initial = client1.get("/api/v1/workbench-config")
                self.assertEqual(initial.status_code, 200)
                cfg = initial.json()

                # 模拟用户修改接收机、限值、因子槽位、扫描标尺/参考电平以及界面/终测偏好
                cfg["receiver"].update({
                    "model": "ESW",
                    "transport": "tcp",
                    "host": "192.168.10.88",
                    "port": 5025,
                    "address": 18,
                })
                cfg["scan"].update({
                    "limitA": "cispr32_a",
                    "limitB": "cispr32_a",
                    "referenceLevel": 90,
                    "scale": "LIN",
                })
                cfg["slots"]["线缆"] = "custom-cable-1"
                cfg["factors"].append({
                    "id": "custom-cable-1",
                    "name": "主测试线缆",
                    "kind": "线缆",
                    "interpolation": "LOG",
                    "phase": "",
                    "points": [[0.15, 0.25], [30.0, 1.15]],
                })
                cfg["ui"] = {
                    "visibility": {"pk": True, "avg": False, "qp": True, "limitA": True, "limitB": False},
                    "limitLineStyle": "dashed",
                    "activeDetector": "QP",
                    "autoMarkTarget": "pk",
                    "finalDetectors": "qp",
                    "bottomTab": "eut",
                    "bottomHeight": 268,
                    "bottomCollapsed": True,
                    "selectedPhase": "L2",
                    "autoLines": "N",
                    "autoFinal": False,
                    "autoConnectReceiver": True,
                    "lastArchiveId": "222_2026-12-04",
                    "lastRecordId": "rec-016",
                    "batchFinal": {
                        "pkMode": "qp",
                        "peakMode": "off",
                        "settleMode": "cispr15",
                        "mtS": 2.0,
                        "maxWaitS": 15.0,
                        "peakHoldS": 7.0,
                        "spanKhz": 12.0,
                    },
                    "eutDefaults": {
                        "operator": "李工",
                        "site": "传导实验室 1#",
                        "temp": "24℃",
                        "humidity": "52%",
                        "airPress": "101.2 kPa",
                    },
                }

                saved = client1.put("/api/v1/workbench-config", json=cfg)
                self.assertEqual(saved.status_code, 200, saved.text)

            # 模拟关闭软件后重新启动（重新实例化应用和 SQLite 存储）
            app2 = create_app(dist_dir=Path("__nonexistent__"), db_path=db_path, simulation_enabled=True)
            with TestClient(app2) as client2:
                reloaded = client2.get("/api/v1/workbench-config")
                self.assertEqual(reloaded.status_code, 200)
                data = reloaded.json()

                self.assertEqual(data["receiver"]["model"], "ESW")
                self.assertEqual(data["receiver"]["transport"], "tcp")
                self.assertEqual(data["receiver"]["host"], "192.168.10.88")
                self.assertEqual(data["receiver"]["port"], 5025)
                self.assertEqual(data["scan"]["limitA"], "cispr32_a")
                self.assertEqual(data["scan"]["limitB"], "cispr32_a")
                self.assertEqual(data["scan"]["referenceLevel"], 90)
                self.assertEqual(data["scan"]["scale"], "LIN")
                self.assertEqual(data["slots"]["线缆"], "custom-cable-1")
                self.assertTrue(any(f["id"] == "custom-cable-1" for f in data["factors"]))
                self.assertEqual(data["ui"]["visibility"]["avg"], False)
                self.assertEqual(data["ui"]["limitLineStyle"], "dashed")
                self.assertEqual(data["ui"]["activeDetector"], "QP")
                self.assertEqual(data["ui"]["autoMarkTarget"], "pk")
                self.assertEqual(data["ui"]["finalDetectors"], "qp")
                self.assertEqual(data["ui"]["bottomTab"], "eut")
                self.assertEqual(data["ui"]["bottomHeight"], 268)
                self.assertEqual(data["ui"]["bottomCollapsed"], True)
                self.assertEqual(data["ui"]["selectedPhase"], "L2")
                self.assertEqual(data["ui"]["autoLines"], "N")
                self.assertEqual(data["ui"]["autoFinal"], False)
                self.assertEqual(data["ui"]["autoConnectReceiver"], True)
                self.assertEqual(data["ui"]["lastArchiveId"], "222_2026-12-04")
                self.assertEqual(data["ui"]["lastRecordId"], "rec-016")
                self.assertEqual(data["ui"]["batchFinal"]["peakHoldS"], 7.0)
                self.assertEqual(data["ui"]["batchFinal"]["pkMode"], "qp")
                self.assertEqual(data["ui"]["batchFinal"]["settleMode"], "cispr15")
                self.assertEqual(data["ui"]["eutDefaults"]["operator"], "李工")
                self.assertEqual(data["ui"]["eutDefaults"]["temp"], "24℃")

    def test_legacy_config_without_ui_field_loads_with_defaults(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "legacy.sqlite3"
            store = SimRecordStore(db_path=db_path)
            legacy_payload = store.load_config().model_dump()
            legacy_payload.pop("ui", None)
            # 直接写入缺失 ui 字段的旧版 JSON，验证向后兼容
            with store._connect() as conn:  # noqa: SLF001
                conn.execute(
                    "INSERT INTO workbench_config(id, value) VALUES (1, ?) "
                    "ON CONFLICT(id) DO UPDATE SET value = excluded.value",
                    (json.dumps(legacy_payload, ensure_ascii=False),),
                )

            reloaded = SimRecordStore(db_path=db_path).load_config().model_dump()
            self.assertIn("ui", reloaded)
            self.assertEqual(reloaded["ui"]["limitLineStyle"], "solid")
            self.assertEqual(reloaded["ui"]["batchFinal"]["peakHoldS"], 5.0)
            self.assertEqual(reloaded["ui"]["autoConnectReceiver"], False)

    def test_window_state_save_load_and_clamp(self) -> None:
        from types import SimpleNamespace

        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "window_state.json"
            with mock.patch.object(launcher, "_resolve_window_state_path", return_value=state_path):
                self.assertEqual(launcher._load_window_state(), {"width": 1440, "height": 960})  # noqa: SLF001

                fake_win = SimpleNamespace(width=1600, height=960, x=120, y=80)
                with mock.patch.object(launcher, "_find_window_handle", return_value=0):
                    launcher._save_window_state(fake_win)  # noqa: SLF001
                loaded = launcher._load_window_state()  # noqa: SLF001
                self.assertEqual(loaded, {
                    "width": 1600,
                    "height": 960,
                    "x": 120,
                    "y": 80,
                    "maximized": False,
                })

                # 异常极小尺寸与离屏坐标应被安全钳制/忽略
                state_path.write_text(
                    json.dumps({"width": 320, "height": 200, "x": -9999, "y": 50, "maximized": True}),
                    encoding="utf-8",
                )
                clamped = launcher._load_window_state()  # noqa: SLF001
                self.assertEqual(clamped["width"], 1120)
                self.assertEqual(clamped["height"], 720)
                self.assertNotIn("x", clamped)
                self.assertNotIn("y", clamped)
                self.assertTrue(clamped["maximized"])

    def test_macro_final_avg_modes_smart_all_none(self) -> None:
        import threading
        from types import SimpleNamespace
        from app.receiver_macro import ReceiverMacro
        from app.workbench_config import MacroEntry, WorkbenchConfig

        class _FakeRx:
            def __init__(self) -> None:
                self.orders: list[dict] = []

            def final(self, freqs, mode, dwell, rbw, att, stop, publish, **options):
                self.orders = list(options["point_orders"])
                rows = []
                for order in self.orders:
                    hz = order["frequencyHz"]
                    row = {"freqHz": hz, "targetFreqHz": hz, "qp": 42.0}
                    if "avg" in order["detectors"]:
                        row["avg"] = 38.0
                    rows.append(row)
                publish(rows)

        def run_mode(avg_mode: str):
            cfg = WorkbenchConfig()
            macro = MacroEntry(
                id="home-auto", name="全自动测试", lines="L1", strategy="auto_seg",
                margin=6.0, ranges=[], qp=True, avg=True, readOnly=False,
                autoSave=True, quickAuto=True, finalAvgMode=avg_mode,
            )
            runner = ReceiverMacro.__new__(ReceiverMacro)
            runner.macro = macro
            runner.config = cfg
            runner.peak_auto = True
            runner.plan = (None, None, None)
            runner.lock = threading.Lock()
            runner.progress = {"control": "running", "markers": [], "finalCompleted": 0, "finalTotal": 0}
            runner.job = {"finalProgress": None}
            runner.correction = lambda hz: 0.0
            runner.curves = {"PK": lambda mhz: 56.0, "QP": lambda mhz: 56.0, "AVG": lambda mhz: 46.0}
            # 构造 2 个代表频点（成对 PK + AVG）：频点 1 AVG 余量 2.0 dB (<6 dB 临界)；频点 2 AVG 余量 20.0 dB (安全)
            candidates = [
                {"id": "PK-1", "rawIndex": 1, "freqHz": 1_000_000.0, "targetFreqHz": 1_000_000.0,
                 "detector": "PK", "readingDb": 52.0, "rawDb": 52.0, "factorDb": 0.0,
                 "limitDb": 56.0, "marginDb": 4.0, "passed": True, "remark": "预扫标点"},
                {"id": "AVG-1", "rawIndex": 1, "freqHz": 1_000_000.0, "targetFreqHz": 1_000_000.0,
                 "detector": "AVG", "readingDb": 44.0, "rawDb": 44.0, "factorDb": 0.0,
                 "limitDb": 46.0, "marginDb": 2.0, "passed": True, "remark": "预扫标点"},
                {"id": "PK-2", "rawIndex": 2, "freqHz": 5_000_000.0, "targetFreqHz": 5_000_000.0,
                 "detector": "PK", "readingDb": 36.0, "rawDb": 36.0, "factorDb": 0.0,
                 "limitDb": 56.0, "marginDb": 20.0, "passed": True, "remark": "预扫标点"},
                {"id": "AVG-2", "rawIndex": 2, "freqHz": 5_000_000.0, "targetFreqHz": 5_000_000.0,
                 "detector": "AVG", "readingDb": 26.0, "rawDb": 26.0, "factorDb": 0.0,
                 "limitDb": 46.0, "marginDb": 20.0, "passed": True, "remark": "预扫标点"},
            ]
            rx = _FakeRx()
            out = runner._measure_final(rx, threading.Event(), candidates)  # noqa: SLF001
            return rx.orders, out

        # 1. smart：仅临界点(1MHz)测 qp_avg，高余量点(5MHz)仅测 qp
        orders_smart, out_smart = run_mode("smart")
        self.assertEqual([o["detectors"] for o in orders_smart], ["qp_avg", "qp"])
        self.assertEqual(len(out_smart), 4)
        avg_remarks = {m["freqHz"]: m["remark"] for m in out_smart if m["detector"] == "AVG"}
        self.assertEqual(avg_remarks[1_000_000.0], "实机终测")
        self.assertEqual(avg_remarks[5_000_000.0], "预扫标点")

        # 2. all：全部测 qp_avg，全部为实机终测
        orders_all, out_all = run_mode("all")
        self.assertEqual([o["detectors"] for o in orders_all], ["qp_avg", "qp_avg"])
        self.assertTrue(all(m["remark"] == "实机终测" for m in out_all))

        # 3. none：全部仅测 qp，AVG 均保持预扫标点
        orders_none, out_none = run_mode("none")
        self.assertEqual([o["detectors"] for o in orders_none], ["qp", "qp"])
        self.assertTrue(all(m["remark"] == "预扫标点" for m in out_none if m["detector"] == "AVG"))

if __name__ == "__main__":
    unittest.main()
