from contextlib import contextmanager
from pathlib import Path
import socketserver
import struct
from tempfile import TemporaryDirectory
from threading import Thread
import time
import unittest

from fastapi.testclient import TestClient

from backend.app.esw import decode_scan_block
from backend.app.main import create_app


class ScpiHandler(socketserver.StreamRequestHandler):
    def handle(self):
        fixture = self.server
        aborted = False
        abort_at = 0.0
        meter_started = False
        scripted_reads = 0
        settings = {":FREQ:STOP": "30000000", ":SCAN1:STOP": "30000000", ":SENSe:FSCan:SCAN1:STOP": "30000000"}
        while line := self.rfile.readline():
            command = line.decode("ascii").strip()
            fixture.commands.append(command)
            if command == fixture.silent_command:
                continue
            if command == ":SENSe:FSCan:SCAN:ABORt":
                aborted = True
                abort_at = time.monotonic()
            elif command == ":INITiate2:IMMediate":
                aborted = False
                scripted_reads = 0
            if command == ":INITiate1:IMMediate":
                meter_started = True
                if fixture.require_scan_cleanup:
                    assert settings.get(":TRACe:FEED:CONTrol") == "NEVer"
                    assert not fixture.hold_scan or aborted and time.monotonic() - abort_at >= 0.2
            if command == "*OPC?" and meter_started:
                meter_started = False
                if fixture.drop_meter_opc:
                    fixture.drop_meter_opc = False
                    continue
            elif command == "*OPC?" and aborted and time.monotonic() - abort_at < 0.2:
                continue
            answers = {
                "*IDN?": fixture.identity, "*OPC?": "1", ":SYST:ERR?": '0,"No error"',
                ":CORR:TRAN:STAT?": "0", "*ESR?": "1",
                ":STAT:QUES:POW:COND?": "0", ":STAT:QUES:POW:EVEN?": "0",
                ":STAT:OPER:COND?": "0" if fixture.hold_scan else "512",
                ":BAND?": "9000",
                ":TRAC? SING": "17.25,12.5" if "," in settings.get(":DET:REC", "QPE,CAV") else "12.5",
            }
            if command == ":TRAC? SCAN":
                fixture.scan_reads += 1
                if fixture.scan_blocks is not None:
                    status, count = (fixture.scan_blocks[scripted_reads]
                                     if scripted_reads < len(fixture.scan_blocks) else (0, 0))
                    scripted_reads += 1
                    data = struct.pack(f"<6I{count * 2}f", status, count, 1, 1, 0, 0,
                                       *([16.0] * count), *([12.0] * count)) + bytes(count)
                else:
                    status = 1 if fixture.hold_after_block else 0xC01
                    if fixture.hold_after_block:
                        fixture.hold_scan = True
                    data = struct.pack("<6I6f", status, 3, 1, 1, 0, 0, 16, 21, 19, 12, 13, 14) + b"\0\0\0"
                size = str(len(data)).encode("ascii")
                self.wfile.write(b"#" + str(len(size)).encode("ascii") + size + data + b"\n")
            elif command in answers or command.endswith("?"):
                self.wfile.write((answers.get(command, settings.get(command[:-1], "invalid")) + "\n").encode("ascii"))
            elif " " in command:
                key, value = command.split(" ", 1)
                settings[key] = value
                if key == ":INPut:TYPE":
                    settings[":INPut:COUPling"] = "AC"


@contextmanager
def scpi_fixture(identity):
    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), ScpiHandler) as server:
        server.daemon_threads = True
        server.identity = identity
        server.commands = []
        server.hold_scan = False
        server.hold_after_block = False
        server.silent_command = None
        server.scan_reads = 0
        server.scan_blocks = None
        server.drop_meter_opc = False
        server.require_scan_cleanup = False
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


IDENTITIES = {
    "ESW": "Rohde&Schwarz,ESW8,TEST-1,4.00",
    "ESR": "Rohde&Schwarz,ESR7,TEST-2,3.00",
}
CONTROL = {"X-AfroCE-Control": "AfroCE"}


def configure(client, fixture, model):
    config = client.get("/api/v1/workbench-config").json()
    config["receiver"].update(model=model, transport="tcp", host="127.0.0.1", port=fixture.server_address[1])
    config["scan"].update(scanKind="receiver", scanTableId="", start=0.15, stop=0.159, rbw=9, step=4.5, dwell=5)
    assert client.put("/api/v1/workbench-config", json=config).status_code == 200


def wait_for_job(client, status):
    for _ in range(320):
        job = client.get("/api/v1/receiver").json()["job"]
        if job["status"] == status:
            return job
        if job["status"] == "failed":
            raise AssertionError(job)
        time.sleep(0.025)
    raise AssertionError(job)


class EswCompatibleReceiverTest(unittest.TestCase):
    def test_esw_uses_rs_scan_and_final_dialect(self):
        identity = IDENTITIES["ESW"]
        with TemporaryDirectory() as root, scpi_fixture(identity) as fixture:
            with TestClient(create_app(db_path=Path(root) / "test.sqlite"), client=("127.0.0.1", 1234)) as client:
                configure(client, fixture, "ESW")
                self.assertEqual(client.post("/api/v1/receiver/connect").status_code, 403)
                self.assertEqual(client.post("/api/v1/receiver/connect", headers=CONTROL).json()["identity"], identity)
                self.assertEqual(fixture.commands, ["*IDN?"])
                self.assertEqual(client.post("/api/v1/receiver/scan", headers=CONTROL).status_code, 200)
                scan = wait_for_job(client, "completed")
                self.assertEqual([p["freqHz"] for p in scan["points"]], [150000, 154500, 159000])
                self.assertEqual([p["pk"] for p in scan["points"]], [16, 21, 19])
                self.assertEqual([p["avg"] for p in scan["points"]], [12, 13, 14])
                delta = client.get("/api/v1/receiver", params={"job_id": scan["id"], "from_index": 2}).json()["job"]
                self.assertEqual(delta["startIndex"], 2)
                self.assertEqual(len(delta["points"]), 1)
                self.assertEqual(client.post("/api/v1/receiver/final", headers=CONTROL,
                                             json={"frequenciesHz": [154500], "detectors": "qp_avg"}).status_code, 200)
                job = wait_for_job(client, "completed")
                self.assertEqual(job["points"], [{"freqHz": 154500, "qp": 17.25, "avg": 12.5}])
                self.assertIn(":CORR:TRAN:STAT?", fixture.commands)
                # Cross-model mixed items parity (PK->qp_avg + AVG->avg) & cispr15 dwell
                self.assertEqual(client.post("/api/v1/receiver/final", headers=CONTROL, json={
                    "items": [
                        {"frequencyHz": 154500, "detectors": "qp_avg"},
                        {"frequencyHz": 500000, "detectors": "avg"},
                    ],
                    "settleMode": "smart", "mtS": 1.0,
                }).status_code, 200)
                mixed = wait_for_job(client, "completed")
                self.assertEqual(len(mixed["points"]), 2)
                self.assertIn("qp", mixed["points"][0])
                self.assertIn("avg", mixed["points"][0])
                self.assertNotIn("qp", mixed["points"][1])
                self.assertIn("avg", mixed["points"][1])
                self.assertIn(":DET:REC QPE,CAV", fixture.commands)
                self.assertIn(":DET:REC CAV", fixture.commands)

    def test_wrong_model_and_simulation_disabled(self):
        with TemporaryDirectory() as root, scpi_fixture(IDENTITIES["ESR"]) as fixture:
            with TestClient(create_app(db_path=Path(root) / "test.sqlite"), client=("127.0.0.1", 1234)) as client:
                configure(client, fixture, "ESW")
                self.assertFalse(client.get("/api/v1/health").json()["simulationEnabled"])
                for path in ("prescan/tasks", "final-tasks", "sim-records"):
                    self.assertEqual(client.post("/api/v1/" + path, json={}).status_code, 403)
                self.assertEqual(client.post("/api/v1/receiver/connect", headers=CONTROL).status_code, 502)
                self.assertEqual(client.post("/api/v1/receiver/scan", headers=CONTROL).status_code, 409)
                self.assertEqual(fixture.commands, ["*IDN?"])

    def test_stop_waits_for_confirmed_abort(self):
        with TemporaryDirectory() as root, scpi_fixture(IDENTITIES["ESW"]) as fixture:
            fixture.hold_scan = True
            with TestClient(create_app(db_path=Path(root) / "test.sqlite"), client=("127.0.0.1", 1234)) as client:
                configure(client, fixture, "ESW")
                client.post("/api/v1/receiver/connect", headers=CONTROL).raise_for_status()
                client.post("/api/v1/receiver/scan", headers=CONTROL).raise_for_status()
                end = time.monotonic() + 3
                while ":STAT:OPER:COND?" not in fixture.commands and time.monotonic() < end:
                    time.sleep(0.01)
                self.assertIn(":STAT:OPER:COND?", fixture.commands)
                self.assertEqual(client.post("/api/v1/receiver/scan", headers=CONTROL).status_code, 409)
                client.post("/api/v1/receiver/stop", headers=CONTROL).raise_for_status()
                self.assertEqual(wait_for_job(client, "stopped")["received"], 0)
                self.assertIn(":ABOR", fixture.commands)
                self.assertIn(":TRAC:FEED:CONT NEV", fixture.commands)

    def test_decoder_rejects_overload_and_truncation(self):
        front = struct.pack(">6If", 0xC01, 1, 1, 0, 0, 0, 18)
        self.assertEqual(decode_scan_block(front + b"\0", 1)[1:], (1, [(18.0,)]))
        empty_block = struct.pack("<6I", 0, 0, 1, 1, 0, 0)
        self.assertEqual(decode_scan_block(empty_block, 2, allow_empty=True), (0, 0, []))
        padded_empty_block = struct.pack("<6I", 1, 0, 1, 1, 0, 0) + b"\x00" * 8
        self.assertEqual(decode_scan_block(padded_empty_block, 2, allow_empty=True), (1, 0, []))
        # 50-byte padded block (count=2, slots=2, +8 bytes)
        padded_two_header = struct.pack("<6I2I4f2B", 1, 2, 1, 1, 0, 0, 0, 0, 10.0, 11.0, 2.0, 3.0, 0, 0)
        self.assertEqual(decode_scan_block(padded_two_header, 2, allow_empty=True), (1, 2, [(10.0, 11.0), (2.0, 3.0)]))
        padded_two_tail = struct.pack("<6I4f2B8s", 1, 2, 1, 1, 0, 0, 10.0, 11.0, 2.0, 3.0, 0, 0, b"\x00" * 8)
        self.assertEqual(decode_scan_block(padded_two_tail, 2, allow_empty=True), (1, 2, [(10.0, 11.0), (2.0, 3.0)]))
        zero_pk = struct.pack("<6I4f2B8s", 1, 2, 1, 1, 0, 0, 0, 0, -12, -13, 0, 0, b"\0" * 8)
        self.assertEqual(decode_scan_block(zero_pk, 2, allow_empty=True), (1, 2, [(0.0, 0.0), (-12.0, -13.0)]))
        self.assertEqual(decode_scan_block(b"", 2, allow_empty=True), (0, 0, []))
        with self.assertRaisesRegex(ValueError, "过载"):
            decode_scan_block(front + b"\x04", 1)
        with self.assertRaises(ValueError):
            decode_scan_block(front[:-10], 1)
