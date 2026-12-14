from pathlib import Path
from contextlib import closing
import json
from tempfile import TemporaryDirectory
import sys
import unittest

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.archive_cipher import connect_database
from app.main import create_app
from app.receiver_routes import ScanOrder

PATH = "/api/v1/archive-library"


def record(seq, pk=55):
    return {"seqNo": seq, "customer": "试验", "testDate": "2026-11-21",
            "limitId": "cispr32_b", "trace": [{"f": 0.15, "pk": pk, "avg": 45, "factor": 1.2}],
            "marks": [{"f": 0.15, "det": "PK", "actual": pk, "limit": 66, "margin": 66 - pk, "pass": True}]}


class ArchiveLibraryTests(unittest.TestCase):
    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name).resolve()
        self.app = create_app(db_path=self.root / "test.sqlite")
        self.client = self.enterContext(TestClient(self.app, client=("127.0.0.1", 1234)))

    def import_records(self, *records):
        return self.client.post(PATH + "/import?filename=archive.json", json={"records": records})

    def list_records(self):
        return self.client.get(PATH).json()

    def test_import_retry_and_atomic_rollback(self):
        self.assertEqual(self.import_records(record(1), record(2)).json(), {"imported": 2, "skipped": 0})
        self.assertEqual(self.import_records(record(2)).json(), {"imported": 0, "skipped": 1})
        invalid = {"seqNo": 4, "traceCol": {"v": 3, "n": 1, "ch": ["pk"], "b": "0", "segs": [[0.15, 1, 2]]}}
        self.assertEqual(self.import_records(record(3), invalid).status_code, 422)
        self.assertEqual(len(self.list_records()), 2)

    def test_compact_session_keeps_order_selection_and_deleted_sequence(self):
        item = self.client.post(PATH + "/new", json={"customer": "试验", "date": "2026-11-21"})
        self.assertEqual(item.status_code, 201)
        archive_id = item.json()["id"]
        endpoint = f"{PATH}/{archive_id}/session"
        empty = self.client.get(endpoint, params={"compact": True}).json()
        self.assertTrue(empty["records"][0]["archivePlaceholder"])
        self.assertEqual(empty["nextSeqNo"], 1)

        ids = self.app.state.archive_library.import_docs(
            [{**record(seq, 50 + seq), "archiveId": archive_id} for seq in (1, 2, 3)],
            "local", "fixture.json", identify=True,
        )["recordIds"]
        self.client.post(PATH + "/batch", json={"action": "delete", "ids": [ids[2]]}).raise_for_status()
        full = self.client.get(endpoint).raise_for_status().json()
        compact = self.client.get(f"{PATH}/{ids[0]}/session", params={"compact": True, "selected": ids[0]})
        compact = compact.raise_for_status().json()
        self.assertEqual(compact["archiveId"], archive_id)
        self.assertEqual(compact["nextSeqNo"], 4)
        self.assertEqual(compact["recordCount"], 2)
        self.assertEqual([row["libraryId"] for row in compact["directory"]], [ids[1], ids[0]])
        self.assertEqual(compact["records"], [full["records"][1]])
        self.assertEqual(self.client.get(endpoint, params={"compact": True, "selected": ids[2]})
                         .raise_for_status().json()["records"], [full["records"][0]])

        self.import_records(record(11), record(12)).raise_for_status()
        legacy = next(row["id"] for row in self.list_records() if row["seqNo"] == 11)
        legacy_endpoint = f"{PATH}/{legacy}/session"
        full = self.client.get(legacy_endpoint).raise_for_status().json()
        compact = self.client.get(legacy_endpoint, params={"compact": True, "selected": legacy})
        self.assertEqual(compact.raise_for_status().json()["records"], [full["records"][1]])

    def test_batch_copy_merge_edit_recycle_restore(self):
        self.import_records(record(1), record(2, 59)).raise_for_status()
        ids = [item["id"] for item in self.list_records()]

        def batch(action, selected, **extra):
            return self.client.post(PATH + "/batch", json={"action": action, "ids": selected, **extra})

        self.assertEqual(batch("delete", [ids[0], "a" * 64]).status_code, 404)
        self.assertEqual(len(self.list_records()), 2)
        merged = batch("merge", ids).json()["id"]
        combined = self.client.get(PATH + "/" + merged).json()["records"][0]
        self.assertEqual((combined["pk"], combined["qp"]), ([59.0], [None]))
        self.assertEqual(len(combined["marks"]), 2)
        batch("edit", [ids[0]], model="副本", limitId="cispr32_a").raise_for_status()
        updated = self.client.get(PATH + "/" + ids[0]).json()["records"][0]
        self.assertEqual((updated["model"], updated["limitId"], updated["limitBId"]), ("副本", "cispr32_a", "cispr32_b"))
        self.assertEqual(updated["pk"], [59.0])
        batch("delete", [ids[0]]).raise_for_status()
        self.assertEqual(self.client.get(PATH + "/" + ids[0]).status_code, 404)
        batch("restore", [ids[0]]).raise_for_status()
        saved = self.client.post(PATH + "/export?format=json", json={"ids": [ids[0]]}).json()
        self.assertEqual(saved["marks"], record(2, 59)["marks"])
        self.assertEqual(saved["revisions"][0]["changes"]["model"], "副本")

    def test_new_pending_record_and_export(self):
        self.import_records(record(1)).raise_for_status()
        body = {"customer": "样品.分部", "date": "2026-11-21"}
        item = self.client.post(PATH + "/new", json=body)
        self.assertEqual(item.status_code, 201)
        self.assertEqual(item.json()["name"], "样品.分部_2026-11-21")
        id_ = item.json()["id"]
        path = self.root / "CE测试档案" / "样品.分部" / "2026" / "11" / "样品.分部_2026-11-21.db"
        self.assertEqual(Path(item.json()["filePath"]), path)
        with closing(connect_database(path)) as disk:
            self.assertTrue(json.loads(disk.execute("SELECT body FROM afroce_records").fetchone()[0])["archivePlaceholder"])
        draft = self.client.get(PATH + "/" + id_).json()
        self.assertEqual(draft["fileName"], "样品.分部_2026-11-21")
        self.assertEqual(draft["records"][0]["pointCount"], 0)
        self.assertTrue(draft["records"][0]["archivePlaceholder"])
        again = self.client.post(PATH + "/new", json=body)
        self.assertEqual(again.status_code, 422)
        self.assertIn("已存在", again.json()["detail"])
        self.assertEqual(set(self.client.get(PATH + "/customers").json()), {"试验", "样品.分部"})
        self.assertEqual(self.client.post(PATH + "/new", json={**body, "customer": "../客户"}).status_code, 422)
        self.assertEqual(self.client.post(PATH + "/export?format=png", json={"ids": [id_]}).status_code, 422)
        self.assertTrue(self.client.post(PATH + "/export?format=xlsx", json={"ids": [id_]}).content.startswith(b"PK"))

    def test_partial_complete_revision_and_rebuild_index_from_disk(self):
        item = self.client.post(PATH + "/new", json={"customer": "回看", "date": "2026-11-26"}).json()
        session_path = PATH + "/" + item["id"]
        receiver = self.app.state.receiver
        receiver.scan_order = ScanOrder(archiveId=item["id"], line="N")
        receiver.scan_config = self.app.state.sim_store.load_config()
        run_id = "1" * 32
        receiver.scan_job = {"id": run_id, "status": "running", "total": 2, "identity": "test receiver", "points": []}
        data = {"runId": run_id, "markers": [], "product": "样品"}
        headers = {"X-AfroCE-Control": "AfroCE"}

        def save():
            return self.client.post(session_path + "/scan", json=data, headers=headers)

        self.assertEqual(save().status_code, 409)
        receiver.scan_job["points"].append({"freqHz": 150000, "pk": 12.0})
        partial = save().json()
        self.assertTrue(partial["partial"])
        self.assertEqual(save().json(), partial)
        receiver.scan_job["points"].append({"freqHz": 154500, "pk": 14.0})
        receiver.scan_job["status"] = "completed"
        complete = save().json()
        self.assertFalse(complete["partial"])
        result = self.client.patch(PATH + "/" + complete["id"], json={"product": "已修订", "line": "N", "customer": "回看", "markers": []})
        result.raise_for_status()
        with closing(connect_database(item["filePath"])) as disk:
            docs = [json.loads(row[0]) for row in disk.execute("SELECT body FROM afroce_records ORDER BY rowid")]
            self.assertEqual([row.get("verdict") for row in docs], ["", "partial", "prescan"])
            self.assertEqual(docs[-1]["revisions"][-1]["changes"]["product"], "已修订")
        with TestClient(create_app(db_path=self.root / "rebuilt.sqlite")) as recovered:
            self.assertEqual(recovered.post(PATH + "/sync-local").json(), {"imported": 3, "skipped": 0, "failed": 0})
            rows = recovered.get(session_path + "/session").json()["records"]
            self.assertEqual([(row["verdict"], row["pk"]) for row in rows], [("prescan", [12.0, 14.0]), ("partial", [12.0])])
            self.assertEqual(rows[0]["product"], "已修订")
