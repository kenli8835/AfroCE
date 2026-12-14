"""Protocol-level regressions with controlled replies; no physical receiver access."""
import socketserver
import threading
import time
import unittest

from backend.app.esw import MeasurementStopped, ScanBand, ScpiSocket
from backend.app.gpib_receiver import GpibIO, LegacyReceiver
from backend.tests.test_gpib_receiver import FakeGpib


class TimedReceiver(FakeGpib):
    def __init__(self):
        super().__init__("visa32")
        self.meter_started = False
        self.meter_error = None
        self.stop_during_meter = None

    def write(self, address, command):
        super().write(address, command)
        if command == ":INITiate1:IMMediate":
            self.meter_started = True

    def query(self, address, command, timeout_ms=3500):
        if command == "*OPC?":
            if self.meter_started:
                if self.meter_error:
                    raise TimeoutError(self.meter_error)
                if timeout_ms < 15000:
                    raise TimeoutError("15 s meter still measuring")
                if self.stop_during_meter:
                    self.stop_during_meter.set()
            elif self.identity.startswith("Rohde") and timeout_ms < 10000:
                raise TimeoutError("REC mode switch still running")
        if command == ":INITiate1:CONTinuous?":
            raise TimeoutError("meter single mode readback unsupported")
        if command == ":CALCulate:METer:POWer?":
            return "17.25,12.5,-1000"
        return super().query(address, command, timeout_ms)


class ReceiverCommandTimingTests(unittest.TestCase):
    def test_esr_set_and_scan_switch_once_and_check_correction_before_start(self):
        plan = [ScanBand(150000, 159000, 9000, 4500, .005, 10, False)], [("PK", "POS"), ("AVG", "CAV")], None
        for scan in (False, True):
            with self.subTest(scan=scan):
                tr = TimedReceiver()
                rx = LegacyReceiver(GpibIO(tr, 20), "ESR")
                pts = []
                if scan:
                    rx.scan(plan, threading.Event(), pts.extend)
                    self.assertEqual([row["avg"] for row in pts], [12, 13, 14])
                else:
                    rx.apply_scan_table(plan, threading.Event())
                commands = [cmd for _, cmd in tr.commands]
                self.assertEqual(commands.count(":INST:SEL REC"), 1)
                self.assertGreater(commands.index(":CORR:TRAN:STAT?"), commands.index(":INST:SEL REC"))
                if scan:
                    self.assertLess(commands.index(":CORR:TRAN:STAT?"), commands.index(":INIT2"))

    def test_esu_enables_panel_display_before_hardware_scan(self):
        plan = [ScanBand(150000, 159000, 9000, 4500, .01, 10, False)], [("PK", "POS"), ("AVG", "CAV")], None
        tr = TimedReceiver()
        rx = LegacyReceiver(GpibIO(tr, 30), "ESU")
        for scan in (False, True):
            with self.subTest(scan=scan):
                tr.commands.clear()
                if scan:
                    rx.scan(plan, threading.Event(), lambda points: None)
                else:
                    rx.apply_scan_table(plan, threading.Event())
                commands = [cmd for _, cmd in tr.commands]
                self.assertLess(commands.index(":SYST:DISP:UPD 1"), commands.index(":SYST:DISP:UPD?"))
                if scan:
                    self.assertLess(commands.index(":SYST:DISP:UPD?"), commands.index(":INIT2"))

    def test_esu_waits_for_idle_after_last_block_before_closing_feed(self):
        class FinishingESU(TimedReceiver):
            tail_polls = None

            def query_bytes(self, address, command, timeout_ms=8000):
                reply = super().query_bytes(address, command, timeout_ms)
                self.tail_polls = iter(("16", "0"))
                return reply

            def query(self, address, command, timeout_ms=3500):
                if command == ":STAT:OPER:COND?" and self.tail_polls is not None:
                    self.commands.append((address, command))
                    return next(self.tail_polls)
                return super().query(address, command, timeout_ms)

        plan = [ScanBand(150000, 159000, 9000, 4500, .01, 20, False)], [("PK", "POS"), ("AVG", "CAV")], None
        transport = FinishingESU()
        points = []
        LegacyReceiver(GpibIO(transport, 30), "ESU").scan(plan, threading.Event(), points.extend)
        commands = [command for _, command in transport.commands]
        tail = commands[commands.index(":TRAC? SCAN") + 1:commands.index(":TRAC:FEED:CONT NEV")]
        self.assertEqual(tail.count(":STAT:OPER:COND?"), 2)
        self.assertEqual(commands[-1], ":SYST:ERR?")
        self.assertEqual(len(points), 3)

    def test_esu_measures_three_holds_but_publishes_only_requested_detector(self):
        tr = FakeGpib("visa32", identity="Rohde&Schwarz,ESU8,TEST,4.43")
        results, progress = [], []
        rx = LegacyReceiver(GpibIO(tr, 30), "ESU")
        rx.final([154500], "qp", .01, 9000, 20, threading.Event(), results.extend,
                 peak_mode="off", on_progress=progress.append)
        self.assertIn(":DET:REC POS,QPE,AVER", [command for _, command in tr.commands])
        self.assertIn(":DISP:BARG:PHOL ON", [command for _, command in tr.commands])
        self.assertEqual(progress[-1]["detectors"], ["PK", "QP", "AVG"])
        self.assertEqual(progress[-1]["maxHold"], {"PK": 25.0, "QP": 17.25, "AVG": 12.5})
        self.assertEqual(results[0]["qp"], 17.25)
        self.assertFalse({"pk", "avg"} & results[0].keys())

    def test_raw_socket_waits_for_delayed_reply_then_restores_timeout(self):
        class SlowReply(socketserver.StreamRequestHandler):
            def handle(self):
                if self.rfile.readline() == b"*OPC?\n":
                    time.sleep(3.15)
                    self.wfile.write(b"1\n")
        with socketserver.TCPServer(("127.0.0.1", 0), SlowReply) as server:
            worker = threading.Thread(target=server.handle_request)
            worker.start()
            io = ScpiSocket(*server.server_address)
            try:
                self.assertEqual(io.query("*OPC?", timeout_ms=6500), "1")
                self.assertEqual(io.sock.gettimeout(), 3.0)
            finally:
                io.close()
                worker.join(8)

