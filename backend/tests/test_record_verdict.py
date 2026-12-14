from copy import deepcopy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.archive_library import _summary
from app.archive_reader import _parse_single_record


class RecordVerdictTests(unittest.TestCase):
    def setUp(self):
        self.doc = dict(scanState="completed", totalPoints=2,
                        trace=[dict(f=.15, pk=70, avg=0), dict(f=.2, pk=12, avg=2)],
                        marks=[dict(f=.15, det="PK", actual=70, limit=66),
                               dict(f=.15, det="QP", actual=66, limit=66, id="fn-1", targetFreq=.15),
                               dict(f=.2, det="AVG", actual=0, limit=56)])

    def check(self, doc, expected):
        self.assertEqual(_parse_single_record(doc, 0).verdict, expected)
        self.assertEqual(_summary(doc)["verdict"], expected)

    def test_archive_detail_and_index_share_verdict(self):
        self.check(self.doc, "pass")
        for state in ("running", "stopped", "failed"):
            self.check(dict(self.doc, scanState=state), "partial")
        self.check(dict(self.doc, totalPoints=3), "partial")
        self.check(dict(self.doc, scanState=None), "prescan")
        for chan in ("pk", "avg"):
            doc = deepcopy(self.doc)
            doc["trace"][1][chan] = None
            self.check(doc, "prescan")

    def test_final_readings_and_coverage(self):
        pk, qp, avg = self.doc["marks"]
        for marks, expected in (([pk, avg], "prescan"), ([dict(qp, id="raw"), avg], "prescan"),
                                ([qp], "prescan"), ([pk, dict(qp, targetFreq=.18), avg], "prescan"),
                                ([pk, dict(qp, actual=None), avg], "prescan"),
                                ([pk, dict(qp, limit=None), avg], "prescan"),
                                ([pk, dict(qp, overload=True), avg], "prescan"),
                                ([pk, dict(qp, actual=66.001), avg], "fail"),
                                ([pk, dict(avg, actual=56.001)], "fail")):
            with self.subTest(expected=expected, marks=marks):
                self.check(dict(self.doc, marks=marks), expected)

