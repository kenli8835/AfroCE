from contextlib import contextmanager
from pathlib import Path
import struct
import time
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend.app.gpib_receiver import legacy_module
from backend.app.main import create_app
from backend.tests.test_esw_receiver import CONTROL, wait_for_job


IDENTITY = "Rohde&Schwarz,ESR7,TEST,3.00"


class FakeGpib:
    def __init__(self, kind, identity=IDENTITY):
        self.kind = kind
        self.identity = identity
        self.commands = []
        self.settings = {":FREQ:STOP": "30000000", ":SCAN1:STOP": "30000000", ":SENSe:FSCan:SCAN1:STOP": "30000000"}
        self.closed = False

    def write(self, address, command):
        self.commands.append((address, command))
        if " " in command:
            key, value = command.split(" ", 1)
            self.settings[key] = value
            if key == ":FREQ:SPAN":
                self.settings.pop(":FREQ:STAR", None)
                self.settings.pop(":FREQ:STOP", None)

    def query(self, address, command, timeout_ms=3500):
        self.commands.append((address, command))
        if command in (":FREQ:STAR?", ":FREQ:STOP?") and command[:-1] not in self.settings:
            cent = float(self.settings.get(":FREQ:CENT", "154500"))
            span = float(self.settings.get(":FREQ:SPAN", "100000"))
            return str(cent + (-span / 2 if command.endswith("STAR?") else span / 2))
        if command == ":SWE:TIME?":
            return self.settings.get(":SWE:TIME", "0.02")
        if command == ":TRAC:DATA? TRACE1":
            return "10,18,41,18,10"
        if command == ":TRAC? PHOLD":
            cent = self.settings.get(":FREQ:CENT", "154500")
            dets = (self.settings.get(":DET:REC") or "QPE,AVER").split(",")
            vals = {"POS": "25.0", "QPE": "17.25", "AVER": "12.5"}
            return ",".join(f"{vals.get(d, '15.0')},{cent}" for d in dets)
        if command == ":TRAC? SING":
            dets = (self.settings.get(":DET:REC") or "QPE,AVER").split(",")
            vals = {"POS": "25.0", "QPE": "17.25", "AVER": "12.5"}
            return ",".join(vals.get(d, "15.0") for d in dets)
        replies = {"*IDN?": self.identity, "*OPC?": "1", ":SYST:ERR?": '0,"No error"',
                   ":CORR:TRAN:STAT?": "0", ":STAT:OPER:COND?": "512",
                   ":STAT:QUES:POW:EVEN?": "0", ":BAND?": "9000"}
        return replies.get(command, self.settings.get(command[:-1], "invalid"))

    def query_bytes(self, address, command, timeout_ms=8000):
        self.commands.append((address, command))
        assert command == ":TRAC? SCAN"
        data = struct.pack("<6I6f", 0xC01, 3, 1, 1, 0, 0, 16, 21, 19, 12, 13, 14) + bytes(3)
        size = str(len(data)).encode("ascii")
        return b"#" + str(len(size)).encode("ascii") + size + data

    def close(self):
        self.closed = True


ESU_IDENTITY = "Rohde&Schwarz,ESU26,TEST,4.00"


class LiveEsu(FakeGpib):
    def __init__(self):
        super().__init__("visa32", identity=ESU_IDENTITY)
        self.sample = 0
        self.fail_command = None
        self.fail_original = "VI_ERROR_TMO (-1073807339)"

    def query(self, address, command, timeout_ms=3500):
        if command == self.fail_command:
            self.commands.append((address, command))
            raise legacy_module("gpib").TransportError(self.fail_original)
        if command in (":FREQ:STAR?", ":FREQ:STOP?", ":SWE:TIME?", ":TRAC:DATA? TRACE1", ":TRAC? SING", ":TRAC? PHOLD"):
            self.commands.append((address, command))
            if command in (":FREQ:STAR?", ":FREQ:STOP?"):
                span = float(self.settings.get(":FREQ:SPAN", "100000"))
                return str(float(self.settings[":FREQ:CENT"]) + (-span / 2 if command.endswith("STAR?") else span / 2))
            if command == ":SWE:TIME?":
                return self.settings.get(":SWE:TIME", "0.02")
            if command == ":TRAC:DATA? TRACE1":
                return "10,18,30,41,8"
            if command == ":TRAC? PHOLD":
                cent = self.settings[":FREQ:CENT"]
                dets = (self.settings.get(":DET:REC") or "QPE,AVER").split(",")
                vals = {"POS": "45", "QPE": "22", "AVER": "18"}
                return ",".join(f"{vals.get(d, '20')},{cent}" for d in dets)
            self.sample += 1
            if self.settings.get(":DET:REC") == "POS,QPE,AVER":
                return "45,22,16" if self.sample % 2 else "43,19,18"
            return "22,16"
        return super().query(address, command, timeout_ms)


def wait_for_live(client, matches):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        snapshot = client.get("/api/v1/receiver").json()
        job = snapshot["job"]
        if job and matches(job):
            return snapshot
        if job and job["status"] == "failed":
            raise AssertionError(job)
        time.sleep(.025)
    raise AssertionError(snapshot)


@contextmanager
def configured(transport, **receiver):
    with TemporaryDirectory() as root:
        with TestClient(create_app(db_path=Path(root) / "test.sqlite"), client=("127.0.0.1", 1234)) as client:
            config = client.get("/api/v1/workbench-config").json()
            config["receiver"].update({"model": "ESR", "transport": transport, "address": 20, **receiver})
            config["scan"].update(scanKind="receiver", scanTableId="", start=0.15, stop=0.159,
                                  rbw=9, step=4.5, dwell=5)
            client.put("/api/v1/workbench-config", json=config).raise_for_status()
            yield client


def receiver_post(client, operation, **kwargs):
    return client.post(f"/api/v1/receiver/{operation}", headers=CONTROL, **kwargs)


class GpibReceiverTest(unittest.TestCase):
    def test_scpi_diagnostics_only_queries_connected_idle_receiver(self):
        gpib = legacy_module("gpib")
        transport = FakeGpib("visa", identity=ESU_IDENTITY)
        transport.settings[":FREQ:CENT"] = "1000000"
        queries = {
            "identity": ("*IDN?", ESU_IDENTITY),
            "status": (":STAT:OPER:COND?", "512"),
            "frequency": (":FREQ:CENT?", "1000000"),
            "bandwidth": (":BAND?", "9000"),
        }
        with configured("visa", model="ESU") as client, patch.object(gpib, "create", return_value=transport):
            def inspect(field):
                return receiver_post(client, "diagnostic", json={"field": field})

            self.assertEqual(inspect("identity").status_code, 409)
            receiver_post(client, "connect").raise_for_status()
            for field, (command, response) in queries.items():
                self.assertEqual(inspect(field).raise_for_status().json(), dict(command=command, response=response))
            self.assertEqual(inspect("*RST").status_code, 422)
            session = client.app.state.receiver
            with patch.object(session, "worker") as worker:
                worker.is_alive.return_value = True
                self.assertEqual(inspect("frequency").status_code, 409)
            self.assertEqual(transport.commands, [(20, "*IDN?"), *((20, cmd) for cmd, _ in queries.values())])
            with patch.object(transport, "query", side_effect=gpib.TransportError("VISA connection lost")):
                self.assertEqual(inspect("identity").status_code, 502)
            self.assertTrue(transport.closed)
            self.assertFalse(client.get("/api/v1/receiver").json()["identity"])

    def test_esr_auto_fallback_scan_final_and_disconnect(self):
        gpib = legacy_module("gpib")
        failed = FakeGpib("visa", identity="Rohde&Schwarz,ESU26,WRONG,3.00")
        working = FakeGpib("visa32")
        with configured("auto") as client, patch.object(gpib, "create", side_effect=[failed, working]) as open_port:
            self.assertEqual(receiver_post(client, "connect").json()["identity"], IDENTITY)
            self.assertEqual([call.args[0]["transport"] for call in open_port.call_args_list], ["visa", "visa32"])
            self.assertTrue(failed.closed)
            self.assertEqual(working.commands, [(20, "*IDN?")])
            receiver_post(client, "scan").raise_for_status()
            points = wait_for_job(client, "completed")["points"]
            self.assertEqual([point["freqHz"] for point in points], [150000, 154500, 159000])
            self.assertEqual([point["pk"] for point in points], [16, 21, 19])
            self.assertEqual([point["avg"] for point in points], [12, 13, 14])
            receiver_post(client, "final", json={"frequenciesHz": [154500], "detectors": "qp_avg", "peakHoldS": 0.2, "maxWaitS": 0.2}).raise_for_status()
            pt = wait_for_job(client, "completed")["points"][0]
            # Band B narrowband anti-jump default span = 30 kHz (±15 kHz), clipped at 150 kHz -> center 165 kHz
            self.assertEqual((pt["freqHz"], pt["targetFreqHz"], pt["qp"], pt["avg"]), (165000.0, 154500.0, 17.25, 12.5))
            self.assertEqual(receiver_post(client, "disconnect").json()["identity"], "")
            self.assertTrue(working.closed)

    def test_esr_applies_ref_level_display_range_and_dc_coupling(self):
        gpib = legacy_module("gpib")
        port = FakeGpib("visa32")
        with configured("visa32") as client, patch.object(gpib, "create", return_value=port):
            cfg = client.get("/api/v1/workbench-config").json()
            table_id = "esr-dc-table"
            cfg["scanTables"] = [{
                "id": table_id, "name": "ESR DC 扫描表", "startMhz": .15, "stopMhz": .159,
                "scanMode": "LIN", "measTimeS": 1, "disTop": 80, "disBot": -20,
                "rfInput": "Input 1", "coupling": "DC", "preselector": False, "preamp": False,
                "traDet": "Peak", "trbDet": "AVG",
                "ranges": [{"index": 1, "enabled": True, "startMhz": .15, "stopMhz": .159,
                            "rbwKhz": 9, "dwellMs": 10, "stepKhz": 4.5, "att": "10",
                            "preamp": False, "rfInput": "Input 1"}],
            }]
            cfg["scan"].update(
                scanKind="receiver",
                scanTableId=table_id,
                referenceLevel=80,
                displayRange=100,
            )
            client.put("/api/v1/workbench-config", json=cfg).raise_for_status()
            receiver_post(client, "connect").raise_for_status()
            receiver_post(client, "apply-scan-table", json={"scanTableId": table_id}).raise_for_status()
            cmds_set = [c for addr, c in port.commands if addr == 20]
            self.assertIn(":INP:COUP DC", cmds_set)
            self.assertIn(":DISP:TRAC:Y:SCAL 100", cmds_set)
            self.assertIn(":DISP:TRAC:Y:BOTT -20", cmds_set)

            port.commands.clear()
            receiver_post(client, "scan").raise_for_status()
            wait_for_job(client, "completed")
            cmds_scan = [c for addr, c in port.commands if addr == 20]
            self.assertIn(":INP:COUP DC", cmds_scan)
            self.assertIn(":DISP:TRAC:Y:SCAL 100", cmds_scan)
            self.assertIn(":DISP:TRAC:Y:BOTT -20", cmds_scan)
            self.assertLess(cmds_scan.index(":DISP:TRAC:Y:BOTT -20"), cmds_scan.index(":INIT2"))
            self.assertLess(cmds_scan.index(":INP:COUP DC"), cmds_scan.index(":INIT2"))

            port.commands.clear()
            receiver_post(client, "final", json={"frequenciesHz": [154500], "detectors": "qp_avg", "peakHoldS": 0.2, "maxWaitS": 0.2}).raise_for_status()
            wait_for_job(client, "completed")
            cmds_final = [c for addr, c in port.commands if addr == 20]
            self.assertIn(":INP:COUP DC", cmds_final)

    def test_explicit_adapters_and_serial_limit(self):
        gpib = legacy_module("gpib")
        for mode in ("visa", "visa32", "ni48832", "serial"):
            with self.subTest(mode=mode), configured(mode, serial="com17") as client:
                port = FakeGpib(mode)
                with patch.object(gpib, "create", return_value=port) as open_port:
                    self.assertEqual(receiver_post(client, "connect").json()["identity"], IDENTITY)
                    self.assertEqual(open_port.call_args.args[0]["transport"], mode)
                    self.assertEqual(open_port.call_args.args[0]["serialPort"], "COM17")
                    if mode == "serial":
                        self.assertEqual(receiver_post(client, "scan").status_code, 422)
                        self.assertEqual(port.commands, [(20, "*IDN?")])
                        receiver_post(client, "final", json={"frequenciesHz": [154500], "detectors": "qp_avg"}).raise_for_status()
                        self.assertEqual(wait_for_job(client, "completed")["points"][0]["avg"], 12.5)

    def test_serial_adapter_addresses_receiver_and_queries_identity(self):
        from unittest.mock import MagicMock

        serial = MagicMock()
        serial.Serial.return_value.read.return_value = (IDENTITY + "\n").encode("ascii")
        with configured("serial", serial="COM17") as client, patch.dict("sys.modules", {"serial": serial}):
            self.assertEqual(receiver_post(client, "connect").json()["identity"], IDENTITY)
            serial.Serial.assert_called_once_with("COM17", 115200, timeout=2, write_timeout=3)
            writes = [call.args[0] for call in serial.Serial.return_value.write.call_args_list]
            self.assertEqual(writes[-3:], [b"++addr 20\n", b"*IDN?\n", b"++read eoi\n"])
            receiver_post(client, "disconnect").raise_for_status()
            serial.Serial.return_value.close.assert_called_once()

    def test_esu_live_search_lock_hold_reset_stop_and_commit(self):
        port = LiveEsu()
        with configured("visa32", model="ESU", address=30) as client, patch.object(legacy_module("gpib"), "create", return_value=port):
            receiver_post(client, "connect").raise_for_status()
            result = receiver_post(client, "live-final", json={"frequencyHz": 1_000_000, "line": "L1"})
            job_id = result.raise_for_status().json()["job"]["id"]

            def action(name, **extra):
                return receiver_post(client, "live-final-action", json={"jobId": job_id, "action": name, **extra})

            self.assertEqual(action("commit").status_code, 409)
            self.assertEqual(action("lock", frequencyHz=2e6).status_code, 409)
            self.assertEqual(receiver_post(client, "scan").status_code, 409)
            san = wait_for_live(client, lambda job: bool(job["liveFinal"]["trace"]))["job"]["liveFinal"]
            self.assertEqual((san["peakHz"], san["peakRaw"]), (1_025_000, 41))
            self.assertEqual((san["spanKhz"], san["rbwHz"], san["vbwHz"]), (100.0, 9000.0, 30000.0))
            self.assertEqual(san["mtS"], 1.0)
            # Reconfigure SAN Span / RBW / VBW / SWT, then revert to auto
            action("config", spanKhz=40, rbwKhz=3, vbwKhz=10, swtMs=50).raise_for_status()
            san_custom = wait_for_live(
                client,
                lambda job: job["liveFinal"]["spanKhz"] == 40.0 and bool(job["liveFinal"]["trace"])
                and job["liveFinal"]["pending"] is None,
            )["job"]["liveFinal"]
            self.assertEqual((san_custom["rbwHz"], san_custom["vbwHz"], san_custom["swtMs"]), (3000.0, 10000.0, 50.0))
            action("config", spanKhz=None, rbwKhz=None, vbwKhz=None, swtMs=None).raise_for_status()
            san_auto = wait_for_live(
                client,
                lambda job: job["liveFinal"]["spanKhz"] == 100.0 and bool(job["liveFinal"]["trace"])
                and job["liveFinal"]["pending"] is None,
            )["job"]["liveFinal"]
            self.assertEqual((san_auto["rbwHz"], san_auto["vbwHz"]), (9000.0, 30000.0))
            # Recenter (Mark Center) in SAN mode
            action("recenter", frequencyHz=1_025_000.0).raise_for_status()
            san_re = wait_for_live(
                client,
                lambda job: job["liveFinal"]["centerHz"] == 1_025_000.0 and bool(job["liveFinal"]["trace"])
                and job["liveFinal"]["pending"] is None,
            )["job"]["liveFinal"]
            self.assertEqual(san_re["centerHz"], 1_025_000.0)
            # Lock a manual frequency inside the span and verify continuous dual & hw_cont modes
            manual_hz = 1_000_000.0
            action("lock", frequencyHz=manual_hz).raise_for_status()
            rec = wait_for_live(client, lambda job: job["liveFinal"]["sampleCount"] >= 2)["job"]["liveFinal"]
            self.assertEqual(rec["lockedHz"], manual_hz)
            self.assertEqual(rec["maxHold"], {"PK": 45.0, "QP": 22.0, "AVG": 18.0})
            self.assertEqual(rec["live"], {"PK": 43.0, "QP": 19.0, "AVG": 18.0})
            # Switch to native hardware continuous bargraph mode (CONT ON + PHOLD polling)
            action("config", recMode="hw_cont").raise_for_status()
            rec_hw = wait_for_live(
                client,
                lambda job: job["liveFinal"]["recMode"] == "hw_cont" and job["liveFinal"]["sampleCount"] >= 1
                and job["liveFinal"]["pending"] is None,
            )["job"]["liveFinal"]
            self.assertEqual(rec_hw["maxHold"], {"PK": 45.0, "QP": 22.0, "AVG": 18.0})
            self.assertEqual(rec_hw["live"], {})
            # Change MT (Measurement Time) live in REC mode back to dual
            action("config", mtS=2.0, recMode="dual").raise_for_status()
            rec_mt = wait_for_live(
                client,
                lambda job: job["liveFinal"]["mtS"] == 2.0 and job["liveFinal"]["recMode"] == "dual"
                and job["liveFinal"]["sampleCount"] >= 1 and job["liveFinal"]["pending"] is None,
            )["job"]["liveFinal"]
            self.assertEqual(rec_mt["mtS"], 2.0)
            action("reset").raise_for_status()
            reset = wait_for_live(client, lambda job: job["liveFinal"]["sampleCount"] >= 1
                                  and job["liveFinal"]["pending"] is None)["job"]["liveFinal"]
            self.assertGreaterEqual(reset["sampleCount"], 1)
            action("search").raise_for_status()
            wait_for_live(client, lambda job: job["liveFinal"]["stage"] == "san" and bool(job["liveFinal"]["trace"]))
            action("lock", frequencyHz=san_re["peakHz"]).raise_for_status()
            wait_for_live(client, lambda job: job["liveFinal"]["sampleCount"] >= 2)
            action("stop").raise_for_status()
            stopped = wait_for_live(client, lambda job: job["status"] == "stopped")["job"]["liveFinal"]
            committed = action("commit").raise_for_status().json()
            self.assertEqual(committed["identity"], ESU_IDENTITY)
            self.assertEqual(committed["job"]["liveFinal"], stopped)
            commands = [command for address, command in port.commands if address == 30]
            self.assertIn(":INST:SEL SAN", commands)
            self.assertNotIn(":DISP:TRAC:X:SPAC LIN", commands)
            self.assertIn(":DISP:TRAC1:MODE WRIT", commands)
            self.assertIn(":BAND:VID 30000", commands)
            self.assertIn(":SWE:TIME 0.05", commands)
            self.assertIn(":INST:SEL REC", commands)
            self.assertNotIn(":DISP:FORM SPL", commands)
            self.assertNotIn(":DISP:WIND1:SEL", commands)
            self.assertIn(":FREQ:CENT 1000000", commands)
            self.assertIn(":SWE:TIME 1", commands)
            self.assertIn(":SWE:TIME 2", commands)
            self.assertIn(":DISP:BARG:PHOL ON", commands)
            self.assertIn(":DISP:BARG:PHOL:RES", commands)
            self.assertIn(":INIT1:CONT OFF", commands)
            self.assertIn(":INIT1:CONT ON", commands)
            self.assertIn(":INIT1", commands)
            self.assertIn(":DET:REC POS,QPE,AVER", commands)
            self.assertFalse(port.closed)

    def test_cispr_band_clipping_and_smart_mixed_batch_final(self):
        from backend.app.live_final import clip_span_to_cispr_band, downsample_san_trace

        c, s = clip_span_to_cispr_band(155_000.0, 50.0)
        self.assertEqual((c, s), (175_000.0, 50_000.0))  # clipped start to 150 kHz CISPR Band B edge
        # Verify fixed-grid peak-preserving decimation keeps X-grid fixed and MaxHold strictly monotonic
        sweep1 = [10.0 + (i % 7) for i in range(1001)]
        sweep1[213] = 28.0
        hold1 = list(sweep1)
        t1 = downsample_san_trace(471_500.0, 521_500.0, sweep1, hold1, max_points=251)
        sweep2 = [5.0 + ((i * 3) % 9) for i in range(1001)]
        sweep2[777] = 31.0
        hold2 = [max(a, b) for a, b in zip(hold1, sweep2)]
        t2 = downsample_san_trace(471_500.0, 521_500.0, sweep2, hold2, max_points=251)
        self.assertEqual(len(t1), 251)
        self.assertEqual([p[0] for p in t1], [p[0] for p in t2])
        self.assertTrue(all(p2[2] >= p1[2] for p1, p2 in zip(t1, t2)))
        self.assertTrue(all(p2[2] >= p2[1] for p2 in t2))
        self.assertEqual(max(p[2] for p in t2), 31.0)
        self.assertGreaterEqual(max(p[2] for p in t2 if abs(p[0] - (471_500.0 + 50_000.0 * 213 / 1000)) < 300), 28.0)
        port = FakeGpib("visa32", identity="Rohde&Schwarz,ESCI,TEST,4.00")
        with configured("visa32", model="ESCI", address=20) as client, patch.object(legacy_module("gpib"), "create", return_value=port):
            receiver_post(client, "connect").raise_for_status()
            receiver_post(client, "final", json={
                "items": [
                    {"frequencyHz": 500_000, "detectors": "qp_avg"},
                    {"frequencyHz": 1_000_000, "detectors": "avg"},
                ],
                "settleMode": "smart", "mtS": 0.1, "maxWaitS": 0.5, "peakHoldS": 0.2,
            }).raise_for_status()
            job = wait_for_job(client, "completed")
            self.assertEqual(len(job["points"]), 2)
            self.assertIn("qp", job["points"][0])
            self.assertIn("avg", job["points"][0])
            self.assertNotIn("qp", job["points"][1])
            self.assertIn("avg", job["points"][1])
            self.assertTrue(job["points"][0]["settled"])
            self.assertFalse(job["points"][0]["fluctuating"])
            # Narrowband anti-jump default span is 30 kHz (±15 kHz) in Band B;
            # pure AVG point uses :DET1 AVER while qp_avg point uses :DET1 POS.
            cmds = [c for _, c in port.commands]
            self.assertIn(":FREQ:SPAN 30000", cmds)
            self.assertIn(":DET1 POS", cmds)
            self.assertIn(":DET1 AVER", cmds)

    def test_batch_peak_off_fluctuating_settle_and_overload_guard(self):
        from backend.app.live_final import auto_batch_span_khz

        self.assertEqual(auto_batch_span_khz(50_000.0), 2.0)
        self.assertEqual(auto_batch_span_khz(1_000_000.0), 30.0)
        self.assertEqual(auto_batch_span_khz(45_000_000.0), 200.0)

        # 1) peakMode='off' skips SAN completely; fluctuating live trace prevents premature 2-cycle exit
        class FluctPort(FakeGpib):
            def __init__(self):
                super().__init__("visa32", identity=IDENTITY)
                self.sing_calls = 0
                self.pow_even = "2"  # bit 1 = Underload only (must NOT trigger overload)

            def query(self, address, command, timeout_ms=3500):
                if command == ":STAT:QUES:POW:EVEN?":
                    self.commands.append((address, command))
                    return self.pow_even
                if command == ":TRAC? SING":
                    self.commands.append((address, command))
                    self.sing_calls += 1
                    dets = (self.settings.get(":DET:REC") or "QPE,AVER").split(",")
                    # Drops by 5 dB on cycle 2+ so MaxHold stays flat while live fluctuates -> must NOT settle early
                    vals = (
                        {"POS": "35.0", "QPE": "30.0", "AVER": "20.0"}
                        if self.sing_calls == 1
                        else {"POS": "30.0", "QPE": "25.0", "AVER": "15.0"}
                    )
                    return ",".join(vals.get(d, "20.0") for d in dets)
                if command == ":TRAC? PHOLD":
                    self.commands.append((address, command))
                    cent = self.settings.get(":FREQ:CENT", "500000")
                    dets = (self.settings.get(":DET:REC") or "QPE,AVER").split(",")
                    vals = {"POS": "35.0", "QPE": "30.0", "AVER": "20.0"}
                    return ",".join(f"{vals.get(d, '20.0')},{cent}" for d in dets)
                return super().query(address, command, timeout_ms)

        port = FluctPort()
        with configured("visa32", model="ESR", address=20) as client, patch.object(legacy_module("gpib"), "create", return_value=port):
            receiver_post(client, "connect").raise_for_status()
            receiver_post(client, "final", json={
                "items": [{"frequencyHz": 500_000, "detectors": "qp_avg"}],
                "peakMode": "off", "settleMode": "smart", "mtS": 0.05, "maxWaitS": 0.25,
            }).raise_for_status()
            job = wait_for_job(client, "completed")
            cmds = [c for _, c in port.commands]
            self.assertNotIn(":INST:SEL SAN", cmds)
            self.assertEqual(job["points"][0]["freqHz"], 500_000)
            self.assertEqual(job["points"][0]["driftHz"], 0.0)
            self.assertTrue(job["points"][0]["fluctuating"])
            self.assertFalse(job["points"][0]["settled"])
            self.assertGreaterEqual(port.sing_calls, 3)

            # 2) Real RF/IF overload (bit 0 or bit 2) rejects batch measurement
            port.pow_even = "4"  # IF overload
            receiver_post(client, "final", json={
                "items": [{"frequencyHz": 500_000, "detectors": "qp"}],
                "peakMode": "off", "settleMode": "fixed", "mtS": 0.05, "maxWaitS": 0.1,
            }).raise_for_status()
            failed = wait_for_live(client, lambda j: j["status"] == "failed")
            self.assertIn("过载", failed["job"]["error"])

            # 3) Overload in LiveFinal blocks commit with HTTP 409
            receiver_post(client, "live-final", json={"frequencyHz": 500_000, "mtS": 0.05}).raise_for_status()
            snap = wait_for_live(client, lambda j: j["liveFinal"]["trace"])
            job_id = snap["job"]["id"]
            receiver_post(client, "live-final-action", json={"jobId": job_id, "action": "lock", "frequencyHz": 500_000}).raise_for_status()
            ovl_snap = wait_for_live(client, lambda j: j["liveFinal"]["overload"])
            self.assertTrue(ovl_snap["job"]["liveFinal"]["overload"])
            blocked = receiver_post(client, "live-final-action", json={"jobId": job_id, "action": "commit"})
            self.assertEqual(blocked.status_code, 409)
            self.assertIn("过载", blocked.json()["detail"])
            receiver_post(client, "live-final-action", json={"jobId": job_id, "action": "stop"}).raise_for_status()
            wait_for_live(client, lambda j: j["status"] == "stopped")

    def test_esu_preserves_original_error_and_retries_on_same_session(self):
        port = LiveEsu()
        with configured("visa32", model="ESU") as client, patch.object(legacy_module("gpib"), "create", return_value=port) as opened:
            receiver_post(client, "connect").raise_for_status()
            port.fail_command = ":TRAC:DATA? TRACE1"
            receiver_post(client, "live-final", json={"frequencyHz": 1_000_000}).raise_for_status()
            failed = wait_for_live(client, lambda job: job["status"] == "failed")
            self.assertIn(port.fail_original, failed["job"]["error"])
            self.assertIn(port.fail_command, failed["job"]["error"])
            self.assertEqual(failed["identity"], ESU_IDENTITY)
            self.assertFalse(port.closed)
            port.fail_command = ":BAND?"
            order = {"frequenciesHz": [1_000_000], "detectors": "qp_avg", "peakHoldS": 0.2, "maxWaitS": 0.4}
            receiver_post(client, "final", json=order).raise_for_status()
            failed = wait_for_live(client, lambda job: job["status"] == "failed")
            self.assertIn(port.fail_command, failed["job"]["error"])
            self.assertIn(port.fail_original, failed["job"]["error"])
            self.assertFalse(port.closed)
            port.fail_command = None
            receiver_post(client, "final", json=order).raise_for_status()
            self.assertEqual(wait_for_job(client, "completed")["points"][0]["qp"], 22)
            self.assertEqual(opened.call_count, 1)

    def test_driver_error_and_invalid_com(self):
        gpib = legacy_module("gpib")
        with configured("visa32") as client, patch.object(gpib, "create", side_effect=gpib.TransportError("驱动缺失")):
            failed = receiver_post(client, "connect")
            self.assertEqual(failed.status_code, 502)
            self.assertIn("驱动缺失", failed.json()["detail"])
            self.assertEqual(receiver_post(client, "scan").status_code, 409)
        with configured("serial", serial="USB") as client, patch.object(gpib, "create") as open_port:
            self.assertEqual(receiver_post(client, "connect").status_code, 422)
            open_port.assert_not_called()
