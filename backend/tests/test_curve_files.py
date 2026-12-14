"""Tests for standalone .lmt and .fct INI+table file storage."""
from __future__ import annotations

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from backend.app.curve_files import merge_paired_limits, parse_curve_text, serialize_curve
from backend.app.sim_store import SimRecordStore
from backend.app.workbench_config import CurveEntry, WorkbenchConfig


class CurveFilesTests(unittest.TestCase):
    def test_limit_and_multiphase_lisn_roundtrip(self):
        lim = CurveEntry(
            id="lim_custom_b",
            name="企标传导 Class B (QP)",
            kind="QP",
            interpolation="LOG",
            points=[(0.15, 66.0), (0.5, 56.0), (5.0, 56.0), (5.0, 60.0), (30.0, 60.0)],
            updatedAt="2026-11-26",
        )
        lmt_txt = serialize_curve(lim, is_limit=True)
        self.assertIn("[AfroCE-Limit]", lmt_txt)
        self.assertIn("[Data]", lmt_txt)
        parsed_lim = parse_curve_text(lmt_txt, is_limit=True, fallback_name="fallback")
        self.assertEqual(parsed_lim.id, lim.id)
        self.assertEqual(parsed_lim.name, lim.name)
        self.assertEqual(parsed_lim.points, lim.points)

        lisn = CurveEntry(
            id="fac_env216",
            name="ENV216 LISN",
            kind="LISN",
            interpolation="LOG",
            points=[(0.15, 9.61), (30.0, 9.82)],
            linePoints={"L1": [(0.15, 9.61), (30.0, 9.82)], "N": [(0.15, 9.58), (30.0, 9.79)]},
            lisnControl="ENV216",
            lisnAuto=True,
        )
        fct_txt = serialize_curve(lisn, is_limit=False)
        self.assertIn("[AfroCE-Factor]", fct_txt)
        self.assertIn("[Data:L1]", fct_txt)
        self.assertIn("[Data:N]", fct_txt)
        parsed_lisn = parse_curve_text(fct_txt, is_limit=False, fallback_name="fallback")
        self.assertEqual(parsed_lisn.linePoints, lisn.linePoints)
        self.assertTrue(parsed_lisn.lisnAuto)
        self.assertEqual(parsed_lisn.lisnControl, "ENV216")

    def test_store_syncs_individual_files_and_picks_up_external_drop(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = SimRecordStore(db_path=root / "sim.sqlite3")
            cfg = WorkbenchConfig(
                limits=[
                    CurveEntry(id="lim_1", name="限值A", kind="QP", points=[(0.15, 66.0), (30.0, 60.0)]),
                ],
                factors=[
                    CurveEntry(id="fac_1", name="1#线缆", kind="线缆", points=[(0.15, 0.2), (30.0, 0.8)]),
                ],
            )
            store.save_config(cfg)
            self.assertTrue((root / "limits" / "限值A.lmt").is_file())
            self.assertTrue((root / "factors" / "1#线缆.fct").is_file())

            # Drop an external bare .fct table file into factors/
            (root / "factors" / "外部衰减器.fct").write_text(
                "# External attenuator\n0.15 10.0\n30.0 10.2\n", encoding="utf-8"
            )
            reloaded = store.load_config()
            self.assertEqual({f.name for f in reloaded.factors}, {"1#线缆", "外部衰减器"})
            self.assertEqual([l.name for l in reloaded.limits], ["限值A"])

            # Deleting from config removes the stale .lmt file
            reloaded.limits = []
            store.save_config(reloaded)
            self.assertEqual(list((root / "limits").glob("*.lmt")), [])

    def test_dual_qp_avg_limit_roundtrip_and_auto_merge(self):
        dual = CurveEntry(
            id="lim_dual",
            name="BS EN 50121-5",
            kind="QP+AVG",
            interpolation="LOG",
            points=[(0.15, 79.0), (0.5, 79.0), (0.5, 73.0), (30.0, 73.0)],
            avgPoints=[(0.15, 66.0), (0.5, 66.0), (0.5, 60.0), (30.0, 60.0)],
            updatedAt="2026-11-27",
        )
        txt = serialize_curve(dual, is_limit=True)
        self.assertIn("kind=QP+AVG", txt)
        self.assertIn("[Data:QP]", txt)
        self.assertIn("[Data:AVG]", txt)
        parsed = parse_curve_text(txt, is_limit=True, fallback_name="fallback")
        self.assertEqual(parsed.kind, "QP+AVG")
        self.assertEqual(parsed.points, dual.points)
        self.assertEqual(parsed.avgPoints, dual.avgPoints)

        # Auto-merge separate QP and AVG entries (same name or differing by QP/AVG/AV tag)
        qp1 = CurveEntry(id="id_qp1", name="11KW传导AC电压法限值QP", kind="QP", points=[(0.15, 66.0), (30.0, 60.0)])
        avg1 = CurveEntry(id="id_avg1", name="11KW传导AC电压法限值AVG", kind="AVG", points=[(0.15, 56.0), (30.0, 50.0)])
        qp2 = CurveEntry(id="id_qp2", name="BS EN IEC 61326-1 (QP)", kind="QP", points=[(0.15, 79.0), (30.0, 73.0)])
        avg2 = CurveEntry(id="id_avg2", name="BS EN IEC 61326-1 (AV)", kind="QP", points=[(0.15, 66.0), (30.0, 60.0)])
        pk_keep = CurveEntry(id="id_pk", name="BYD 电压法 PK", kind="PK", points=[(0.15, 70.0), (30.0, 70.0)])
        same_qp = CurveEntry(id="id_same_qp", name="企标A", kind="QP", points=[(0.15, 64.0), (30.0, 58.0)])
        same_avg = CurveEntry(id="id_same_avg", name="企标A", kind="AVG", points=[(0.15, 54.0), (30.0, 48.0)])
        ave_qp = CurveEntry(id="id_ave_qp", name="EN55032 CE-Class B_QP", kind="QP", points=[(0.15, 66.0), (30.0, 60.0)])
        ave_qp_dup = CurveEntry(id="id_ave_qp_dup", name="EN55032 CE-Class B_QP.", kind="QP", points=[(0.15, 66.0), (30.0, 60.0)])
        ave_avg = CurveEntry(id="id_ave_avg", name="EN55032 CE-Class B_AVe", kind="QP", points=[(0.15, 56.0), (30.0, 50.0)])

        merged, remap = merge_paired_limits([qp1, avg1, qp2, avg2, pk_keep, same_qp, same_avg, ave_qp, ave_qp_dup, ave_avg])
        self.assertEqual(len(merged), 5)
        by_id = {e.id: e for e in merged}
        self.assertEqual(by_id["id_ave_qp"].name, "EN55032 CE-Class B")
        self.assertEqual(by_id["id_ave_qp"].kind, "QP+AVG")
        self.assertEqual(by_id["id_ave_qp"].avgPoints, ave_avg.points)
        self.assertEqual(remap["id_ave_avg"], "id_ave_qp")
        self.assertEqual(remap["id_ave_qp_dup"], "id_ave_qp")
        self.assertEqual(by_id["id_qp1"].name, "11KW传导AC电压法限值")
        self.assertEqual(by_id["id_qp1"].kind, "QP+AVG")
        self.assertEqual(by_id["id_qp1"].avgPoints, avg1.points)
        self.assertEqual(remap["id_avg1"], "id_qp1")

        self.assertEqual(by_id["id_qp2"].name, "BS EN IEC 61326-1")
        self.assertEqual(by_id["id_qp2"].kind, "QP+AVG")
        self.assertEqual(by_id["id_qp2"].avgPoints, avg2.points)
        self.assertEqual(remap["id_avg2"], "id_qp2")

        self.assertEqual(by_id["id_same_qp"].name, "企标A")
        self.assertEqual(by_id["id_same_qp"].kind, "QP+AVG")
        self.assertEqual(by_id["id_same_qp"].avgPoints, same_avg.points)
        self.assertEqual(remap["id_same_avg"], "id_same_qp")
        self.assertIn("id_pk", by_id)

        # Store load_config merges on read and remaps scan.limitB to the merged ID
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = SimRecordStore(db_path=root / "sim.sqlite3")
            cfg = WorkbenchConfig(limits=[qp1, avg1])
            cfg.scan.limitA = "id_qp1"
            cfg.scan.limitB = "id_avg1"
            store.save_config(cfg)
            reloaded = store.load_config()
            self.assertEqual(len(reloaded.limits), 1)
            self.assertEqual(reloaded.limits[0].kind, "QP+AVG")
            self.assertEqual(reloaded.scan.limitA, "id_qp1")
            self.assertEqual(reloaded.scan.limitB, "id_qp1")
            self.assertEqual(len(list((root / "limits").glob("*.lmt"))), 1)


if __name__ == "__main__":
    unittest.main()
