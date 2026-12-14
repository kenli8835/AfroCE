from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from pydantic import ValidationError

from backend.app.sim_store import SimRecordStore
from backend.app.workbench_config import MacroEntry, WorkbenchConfig


class StandardScriptConfigTests(unittest.TestCase):
    def setUp(self):
        self.script = dict(standardId="qp", standardName="台架 A", limitA="qp", limitB="avg",
                           startMhz=.15, stopMhz=30, phaseSystem="three")
        self.macro = dict(id="script", name="台架 A · 三相", lines="L2,N", strategy="auto_seg", margin=6,
                          ranges=[(.15, .3), (.3, .5), (.5, 2.5), (2.5, 5), (5, 20), (20, 30)],
                          qp=True, avg=True, readOnly=False, autoSave=True, standardScript=self.script)

    def test_save_reload_with_limit_merge_and_legacy_macro(self):
        old = dict(self.macro, id="old", name="旧的自定义宏", lines="L 相 → N 相", ranges=[(.2, 1), (2, 3)])
        del old["autoSave"], old["standardScript"]
        config = WorkbenchConfig.model_validate({
            "macros": [self.macro, old],
            "limits": [{"id": "qp", "name": "台架 A (QP)", "kind": "QP", "points": [[.15, 66], [30, 60]]},
                       {"id": "avg", "name": "台架 A (AVG)", "kind": "AVG", "points": [[.15, 56], [30, 50]]}],
            "templates": [{"id": "tpl", "name": "模板", "limitA": "qp", "limitB": "avg", "dwell": 70}],
        })
        with TemporaryDirectory() as temp:
            path = Path(temp) / "workbench.sqlite3"
            SimRecordStore(path).save_config(config)
            saved = SimRecordStore(path).load_config()
        self.assertEqual(saved.macros[0].standardScript.model_dump(), dict(self.script, limitB="qp"))
        self.assertTrue(saved.macros[0].autoSave)
        self.assertEqual(saved.macros[0].lines, "L2,N")
        self.assertEqual((saved.templates[0].limitB, saved.templates[0].dwell), ("qp", 70))
        self.assertIsNone(saved.macros[1].standardScript)
        self.assertFalse(saved.macros[1].autoSave)
        self.assertEqual(saved.macros[1].lines, "L 相 → N 相")

    def test_reject_invalid_phase_band_or_measurement_flags(self):
        for changes in [
            {"lines": ""}, {"lines": "L1,L1"}, {"lines": "L,N"}, {"lines": "L2", "standardScript": dict(self.script, phaseSystem="single")},
            {"autoSave": False}, {"qp": False}, {"avg": False}, {"readOnly": True}, {"strategy": "maximum"},
            {"ranges": self.macro["ranges"][:-1]}, {"ranges": [(.15, .25), *self.macro["ranges"][1:]]},
            {"standardScript": dict(self.script, limitA="other")},
        ]:
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                MacroEntry.model_validate(dict(self.macro, **changes))
        single = MacroEntry.model_validate(dict(self.macro, lines="N", standardScript=dict(self.script, phaseSystem="single")))
        self.assertEqual(single.lines, "N")

