from __future__ import annotations

import base64
import json
import struct
import sys
import unittest
import zlib
from pathlib import Path

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.archive_reader import parse_archive_bytes
from app.main import create_app


def _pack_v3(
    segs: list[list[float]],
    channels: dict[str, list[float | None]],
) -> dict:
    ch_names = list(channels.keys())
    n = len(next(iter(channels.values())))
    chunks: list[bytes] = []
    for key in ch_names:
        vals = channels[key]
        prev = 0
        deltas: list[int] = []
        for v in vals:
            if v is None:
                deltas.append(-32768)
            else:
                cur = round(v * 100)
                deltas.append(cur - prev)
                prev = cur
        chunks.append(struct.pack("<" + "h" * n, *deltas))
    blob = base64.b85encode(zlib.compress(b"".join(chunks), level=6)).decode("ascii")
    return {"v": 3, "n": n, "segs": segs, "ch": ch_names, "b": blob}


class TestArchiveReader(unittest.TestCase):
    def test_tracecol_v3_with_qp_and_missing_qp(self) -> None:
        doc_no_qp = {
            "format": "ce_archive_v2",
            "customer": "测试客户",
            "testDate": "2026-11-24",
            "records": [
                {
                    "seqNo": 1,
                    "line": "L1",
                    "limitId": "en55032_b",
                    "verdict": "fail",
                    "traceCol": _pack_v3(
                        [[0.15, 0.005, 4]],
                        {
                            "pk": [60.12, None, 58.34, 55.0],
                            "avg": [48.1, 47.2, 46.3, 44.0],
                        },
                    ),
                    "marks": [
                        {
                            "id": "mk1",
                            "f": 0.16,
                            "det": "PK",
                            "raw": 47.72,
                            "factor": 10.62,
                            "actual": 58.34,
                            "limit": 65.46,
                            "margin": 7.12,
                            "pass": True,
                            "remark": "!",
                        }
                    ],
                },
                {
                    "seqNo": 2,
                    "line": "N",
                    "limitId": "cispr32_b",
                    "verdict": "pass",
                    "traceCol": _pack_v3(
                        [[0.15, 0.005, 3]],
                        {
                            "pk": [52.0, 51.0, 50.0],
                            "avg": [40.0, 39.0, 38.0],
                            "qp": [48.5, 47.5, 46.5],
                        },
                    ),
                    "marks": [],
                },
            ],
        }

        parsed = parse_archive_bytes(
            json.dumps(doc_no_qp).encode("utf-8"),
            file_name="sample.json",
        )
        self.assertTrue(parsed.readOnly)
        self.assertEqual(parsed.recordCount, 2)

        r0 = parsed.records[0]
        self.assertFalse(r0.hasQp)
        self.assertTrue(r0.hasPk)
        self.assertTrue(r0.hasAvg)
        self.assertEqual(r0.freqHz, [150000.0, 155000.0, 160000.0, 165000.0])
        self.assertEqual(r0.pk, [60.12, None, 58.34, 55.0])
        self.assertEqual(r0.qp, [None, None, None, None])
        self.assertEqual(len(r0.marks), 1)
        self.assertEqual(r0.marks[0].rawIndex, 2)
        self.assertEqual(r0.marks[0].freqHz, 160000.0)
        self.assertTrue(r0.marks[0].pass_)

        r1 = parsed.records[1]
        self.assertTrue(r1.hasQp)
        self.assertEqual(r1.qp, [48.5, 47.5, 46.5])

    def test_parse_endpoint_is_readonly_and_does_not_create_tasks(self) -> None:
        single_doc = {
            "seqNo": 9,
            "line": "L1",
            "limitId": "cispr32_b",
            "trace": [
                {"f": 0.15, "pk": 55.5, "avg": 42.1, "qp": None},
                {"f": 0.2, "pk": 53.2, "avg": 40.0, "qp": None},
            ],
            "marks": [],
        }
        app = create_app(dist_dir=Path("__nonexistent__"))
        with TestClient(app) as client:
            resp = client.post(
                "/api/v1/archives/parse?filename=single.json",
                content=json.dumps(single_doc).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            self.assertEqual(resp.status_code, 200)
            body = resp.json()
            self.assertTrue(body["readOnly"])
            self.assertEqual(body["recordCount"], 1)
            self.assertFalse(body["records"][0]["hasQp"])

            health = client.get("/api/v1/health").json()
            self.assertIsNone(health["activeTaskId"])
            self.assertEqual(health["totalTasksInMemory"], 0)


if __name__ == "__main__":
    unittest.main()
