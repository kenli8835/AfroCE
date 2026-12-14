from __future__ import annotations

import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.datasource import (
    MAX_FREQ_HZ,
    MID_KNOT_FREQ_HZ,
    MID_KNOT_INDEX,
    MIN_FREQ_HZ,
    STEP_FREQ_HZ,
    STEP_FREQ_INDEX,
    TOTAL_POINTS,
    SimulatedPrescanDataSource,
)


class TestSimulatedPrescanDataSource(unittest.TestCase):
    def test_dataset_invariants_and_determinism(self) -> None:
        ds_a = SimulatedPrescanDataSource(seed=20261124)
        ds_b = SimulatedPrescanDataSource(seed=20261124)
        self.assertEqual(ds_a.total_points, TOTAL_POINTS)

        full_a = ds_a.read_slice(0, TOTAL_POINTS)
        full_b = ds_b.read_slice(0, TOTAL_POINTS)

        self.assertEqual(full_a.count, TOTAL_POINTS)
        self.assertEqual(full_a.freq_hz, full_b.freq_hz)
        self.assertEqual(full_a.pk, full_b.pk)
        self.assertEqual(full_a.avg, full_b.avg)
        self.assertEqual(full_a.qp, full_b.qp)

        self.assertEqual(full_a.freq_hz[0], MIN_FREQ_HZ)
        self.assertEqual(full_a.freq_hz[MID_KNOT_INDEX], MID_KNOT_FREQ_HZ)
        self.assertEqual(full_a.freq_hz[STEP_FREQ_INDEX], STEP_FREQ_HZ)
        self.assertEqual(full_a.freq_hz[-1], MAX_FREQ_HZ)

        for i in range(TOTAL_POINTS):
            if i > 0:
                self.assertGreater(full_a.freq_hz[i], full_a.freq_hz[i - 1])
            self.assertGreaterEqual(full_a.pk[i], full_a.qp[i])
            self.assertGreaterEqual(full_a.qp[i], full_a.avg[i])

    def test_tail_slice_handling(self) -> None:
        ds = SimulatedPrescanDataSource()
        tail = ds.read_slice(19_950, 400)
        self.assertEqual(tail.start_index, 19_950)
        self.assertEqual(tail.count, 50)
        self.assertEqual(len(tail.freq_hz), 50)
        self.assertEqual(tail.freq_hz[-1], MAX_FREQ_HZ)


if __name__ == "__main__":
    unittest.main()
