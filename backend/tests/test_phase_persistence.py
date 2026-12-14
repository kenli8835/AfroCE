from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Event, RLock
from unittest import TestCase
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.archive_library import ArchiveLibrary
from app.esw import MeasurementStopped
from app.receiver_macro import ReceiverMacro
from app.receiver_routes import MacroOrder
from app.workbench_config import WorkbenchConfig


class PhasePersistenceTests(TestCase):
    def make(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        base = Path(root.name).resolve()
        library = ArchiveLibrary(base / "index.db", base / "archives")
        archive = library.new("QA", "2026-12-01", library.root)
        order = MacroOrder.model_validate(dict(archiveId=archive["id"], line="L1", macro=dict(
            quickAuto=True, name="QA", id="qa", lines="L1,N", qp=False, avg=True,
            strategy="auto_seg", margin=6, ranges=[], autoSave=True, readOnly=False)))
        with patch("app.receiver_macro._control_model", return_value=None):
            macro = ReceiverMacro(WorkbenchConfig(), order, library, RLock())
        macro.job["identity"] = "QA"
        return macro, library

    def test_partial_and_commit_with_lost_response(self):
        macro, lib = self.make()
        native_save = lib.save_scan
        attempts = []
        def save(archive, snapshot, doc):
            result = native_save(archive, snapshot, doc)
            attempts.append((doc["line"], snapshot["id"], result["seqNo"]))
            if len(attempts) == 2:
                raise OSError("lost reply")
            return result
        def acquire(rx, stop, publish, i, line):
            publish([dict(freqHz=150000, pk=10+i, avg=0)])
            if i: raise MeasurementStopped()
            return []
        with patch.object(lib, "save_scan", side_effect=save), patch.object(macro, "_acquire_line", side_effect=acquire):
            with self.assertRaisesRegex(ValueError, "lost reply"):
                macro.run(None, Event(), lambda rows: macro.job["points"].extend(rows))
            self.assertEqual(macro.progress["completedLines"], ["L1"])
            self.assertEqual(macro.progress["pendingLines"], ["N"])
            macro.save_pending()
            macro.save_pending()
        self.assertEqual(attempts[1], attempts[2])
        self.assertEqual([s["status"] for s in macro.progress["saved"]], ["completed", "stopped"])
        rows = [r for r in lib.list_records("local") if not r["archivePlaceholder"]]
        self.assertEqual([(r["seqNo"], r["line"], r["verdict"]) for r in rows],
                         [(2, "N", "partial"), (1, "L1", "prescan")])

    def test_switch_failure_without_points_creates_no_row(self):
        macro, lib = self.make()
        def acquire(rx, stop, publish, i, line):
            if i: raise OSError("switch failed")
            publish([dict(freqHz=150000, pk=0, avg=0)])
            return []
        with patch.object(macro, "_acquire_line", side_effect=acquire), self.assertRaisesRegex(OSError, "switch failed"):
            macro.run(None, Event(), lambda rows: macro.job["points"].extend(rows))
        self.assertEqual([s["line"] for s in macro.progress["saved"]], ["L1"])
        self.assertEqual(macro.progress["pendingLines"], [])

