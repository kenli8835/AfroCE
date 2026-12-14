# -*- coding: utf-8 -*-
"""GPIB 通信层：不需要另装任何软件也能连仪器。

Windows 上访问 GPIB 有三条路，本模块全部内置，按可用性自动挑选：

1. serial  —— Prologix 类「USB 转 GPIB」适配器（COM 口，ASCII 命令）。
   Windows 10/11 自带 CH340 / FTDI 驱动，插上即用，不需要装 VISA。
2. tcp     —— 网口 GPIB 网关 / 仪器 LAN 口（SCPI-RAW），纯 socket。
3. visa    —— 本机若已装 NI-VISA / Keysight IO Libraries，直接调用 visa32.dll
               （不安装、不注册，只探测；没装就跳过，不影响其它两条）。
4. sim     —— 模拟仪器，用于无硬件时演示、培训与自检。

真正的 GPIB 卡（如 NI GPIB-USB-HS）属于内核驱动，任何程序都无法「免安装」接管，
这种情况请用上面第 1 条：Prologix 类适配器（推荐）或网口网关。
"""

from __future__ import annotations

import base64
import ctypes
import os
import queue
import random
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time

# ---------------------------------------------------------------- 基类


class TransportError(Exception):
    pass


class Transport:
    kind = "null"
    label = "未连接"

    def open(self) -> None:
        pass

    def write(self, addr: int, cmd: str) -> None:
        raise NotImplementedError

    def query(self, addr: int, cmd: str, timeout_ms: int = 8000) -> str:
        raise NotImplementedError

    def query_bytes(self, addr: int, cmd: str, timeout_ms: int = 8000) -> bytes:
        raise TransportError("接收机原生扫描需要支持二进制读回的 VISA 或 NI-488.2 接口")

    def close(self) -> None:
        pass

    def describe(self) -> dict:
        return {"kind": self.kind, "label": self.label}


# ---------------------------------------------------------------- 模拟


class SimTransport(Transport):
    """无仪器时的仿真：按线缆损耗模型给出电平，便于演示与流程验证。"""

    kind = "sim"
    label = "模拟仪器（无硬件）"

    def __init__(self):
        self._freq = {"gen": 1e6, "rx": 1e6}
        self._level_dbm = -10.0
        self._out = False
        self._rbw = 120e3
        self._stage = "ref"          # ref / dut
        self._ref_loss = None        # 基准线缆损耗函数
        self._dut_loss = None        # 被测线缆损耗函数
        self._noise = 0.03
        self._seed = random.Random(20261110)

    # 供校准引擎调用
    def simulate(self, stage: str, ref_loss=None, dut_loss=None) -> None:
        self._stage = stage
        if ref_loss is not None:
            self._ref_loss = ref_loss
        if dut_loss is not None:
            self._dut_loss = dut_loss

    def _loss(self, f: float) -> float:
        base = (self._ref_loss or (lambda x: 0.35 * (x / 1e9) ** 0.5))(f)
        if self._stage == "dut":
            base += (self._dut_loss or (lambda x: 0.9 * (x / 1e9) ** 0.5))(f)
        return base

    def write(self, addr: int, cmd: str) -> None:
        c = cmd.strip().upper()
        if addr == 19:
            m = re.search(r":SOUR(?:CE)?:FREQ(?:UENCY)?:CW\s+([0-9.E+-]+)", c)
            if m:
                self._freq["gen"] = float(m.group(1))
            m = re.search(r":SOUR(?:CE)?:POW(?:ER)?(?::AMPL(?:ITUDE)?)?\s+([0-9.E+-]+)", c)
            if m:
                self._level_dbm = float(m.group(1))
            if c.startswith(":OUTP"):
                self._out = "OFF" not in c and c.endswith("ON")
        elif addr == 20:
            m = re.search(r":?(?:SENS|SENSE):FREQ(?:UENCY)?:CW\s+([0-9.E+-]+)", c)
            if m:
                self._freq["rx"] = float(m.group(1))
            m = re.search(r":?(?:SENS|SENSE):BAND(?:WIDTH)?:RES(?:OLUTION)?\s+([0-9.E+-]+)", c)
            if m:
                self._rbw = float(m.group(1))

    def query(self, addr: int, cmd: str, timeout_ms: int = 8000) -> str:
        c = cmd.strip().upper()
        if c in ("*IDN?", "*IDN"):
            if addr == 19:
                return "Agilent Technologies,N5181A,MY50123456,B.01.85"
            if addr == 20:
                return "Rohde&Schwarz,ESU,100123,4.70"
            return "SIM,UNKNOWN,0,0"
        if c in ("*OPC?", "*OPC"):
            return "1"
        if addr == 20 and ("Y?" in c or "LEV" in c or c.startswith(":FETC") or "RES?" in c):
            f = self._freq["rx"]
            dbm = self._level_dbm - self._loss(f) + self._seed.gauss(0, self._noise)
            # 和真实仪器一致：程序会把接收机单位设成 dBm，模拟器也直接回 dBm
            return "%.2f" % dbm
        return ""


# ---------------------------------------------------------------- 串口 Prologix


class SerialTransport(Transport):
    """Prologix 兼容适配器（GPIB-USB / GPIB-Ethernet 的串口模式）。"""

    kind = "serial"

    def __init__(self, port: str, baud: int = 115200):
        self.port = port
        self.baud = baud
        self.label = "串口 " + port
        self._ser = None
        self._addr = None

    def open(self) -> None:
        try:
            import serial
        except Exception as exc:      # pragma: no cover
            raise TransportError("缺少串口组件：%s" % exc)
        self._ser = serial.Serial(self.port, self.baud, timeout=2, write_timeout=3)
        time.sleep(0.15)
        self._cmd("++mode 1")        # 控制器模式
        self._cmd("++auto 0")        # 不自动读，改为 ++read
        self._cmd("++eoi 1")
        self._cmd("++eos 2")         # 追加 CRLF
        self._cmd("++read_tmo_ms 3000")

    def _cmd(self, s: str) -> None:
        if not self._ser:
            raise TransportError("串口未打开")
        self._ser.write((s + "\n").encode("ascii", "ignore"))
        self._ser.flush()

    def _select(self, addr: int) -> None:
        if self._addr != addr:
            self._cmd("++addr %d" % int(addr))
            self._addr = addr

    def write(self, addr: int, cmd: str) -> None:
        self._select(addr)
        self._ser.write((cmd + "\n").encode("ascii", "ignore"))
        self._ser.flush()

    def query(self, addr: int, cmd: str, timeout_ms: int = 8000) -> str:
        self.write(addr, cmd)
        self._cmd("++read eoi")
        deadline = time.time() + timeout_ms / 1000.0
        buf = b""
        self._ser.timeout = 0.2
        while time.time() < deadline:
            chunk = self._ser.read(256)
            if chunk:
                buf += chunk
                if buf.endswith(b"\n"):
                    break
            elif buf:
                break
        text = buf.decode("ascii", "ignore").strip()
        if not text:
            raise TransportError("读取超时（%s 未响应 %s）" % (self.port, cmd))
        return text

    def close(self) -> None:
        try:
            if self._ser:
                self._ser.close()
        except Exception:
            pass
        self._ser = None


# ---------------------------------------------------------------- TCP (SCPI-RAW)


class TcpTransport(Transport):
    kind = "tcp"

    def __init__(self, host: str, port: int = 5025):
        self.host = host
        self.port = int(port)
        self.label = "TCP %s:%d" % (host, port)
        self._sock = None
        self._addr = None

    def open(self) -> None:
        self._sock = socket.create_connection((self.host, self.port), timeout=4)
        self._sock.settimeout(4)

    def _select(self, addr: int) -> None:
        # 网口网关：用 ++addr 切设备（Prologix Ethernet 同协议）
        if self._addr != addr:
            self._sock.sendall(("++addr %d\n" % int(addr)).encode())
            self._addr = addr
            time.sleep(0.05)

    def write(self, addr: int, cmd: str) -> None:
        self._select(addr)
        self._sock.sendall((cmd + "\n").encode("ascii", "ignore"))

    def query(self, addr: int, cmd: str, timeout_ms: int = 8000) -> str:
        self.write(addr, cmd)
        deadline = time.monotonic() + timeout_ms / 1000.0
        buf = b""
        original_timeout = self._sock.gettimeout()
        try:
            while (remaining := deadline - time.monotonic()) > 0:
                self._sock.settimeout(remaining)
                try:
                    chunk = self._sock.recv(512)
                except socket.timeout:
                    break
                if not chunk:
                    break
                buf += chunk
                if b"\n" in chunk:
                    break
        finally:
            self._sock.settimeout(original_timeout)
        text = buf.decode("ascii", "ignore").strip()
        if not text:
            raise TransportError("TCP 读取超时：%s" % cmd)
        return text

    def close(self) -> None:
        try:
            if self._sock:
                self._sock.close()
        except Exception:
            pass


# ---------------------------------------------------------------- VISA（可选）


def _visa_paths() -> list[str]:
    cands = [
        os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "System32", "visa32.dll"),
        r"C:\Program Files\IVI Foundation\VISA\Win64\Bin\visa32.dll",
        r"C:\Program Files (x86)\IVI Foundation\VISA\WinNT\Bin\visa32.dll",
        r"C:\Program Files\Keysight\IO Libraries Suite\bin\visa32.dll",
        r"C:\Program Files (x86)\Keysight\IO Libraries Suite\bin\visa32.dll",
        r"C:\Program Files\National Instruments\Shared\VISA\Win64\Bin\visa32.dll",
        r"C:\Program Files (x86)\National Instruments\Shared\VISA\WinNT\Bin\visa32.dll",
    ]
    return [p for p in cands if os.path.exists(p)]


def visa_available() -> bool:
    try:
        return bool(_visa_paths())
    except Exception:
        return False


class VisaTransport(Transport):
    """本机已有 VISA 运行库时直接调用（不安装任何东西）。"""

    kind = "visa"
    VI_NULL = 0
    VI_ATTR_TMO_VALUE = 0x3FFF001A

    @staticmethod
    def _check(status: int, operation: str) -> None:
        if status >= 0:
            return
        code = status & 0xFFFFFFFF
        detail = {
            0xBFFF009E: "VISA 无法加载驱动库。如果旧软件能连接，请试用 32 位 VISA 兼容接口",
            0xBFFF00A5: "本机 VISA 未配置此 GPIB 控制器，请在适配器管理工具中确认接口名（如 GPIB0）和驱动识别状态",
            0xBFFF0011: "未找到该资源，请核对控制器接口名和接收机地址",
            0xBFFF005F: "GPIB 设备无响应，请检查接收机电源、线缆和地址",
            0xBFFF0015: "通信超时，请检查接收机电源、线缆和地址",
        }.get(code, "")
        raise TransportError("%s失败（0x%08X）%s" % (operation, code, "：" + detail if detail else ""))

    def __init__(self, resource_prefix: str = "GPIB0"):
        self.prefix = resource_prefix
        self.label = "VISA %s::INSTR" % resource_prefix
        self._rm = ctypes.c_long(0)
        self._sessions: dict[int, ctypes.c_long] = {}
        self._lib = None

    def open(self) -> None:
        paths = _visa_paths()
        if not paths:
            raise TransportError("本机没有 VISA 运行库")
        self._lib = ctypes.WinDLL(paths[0])
        st = self._lib.viOpenDefaultRM(ctypes.byref(self._rm))
        self._check(st, "打开 VISA 资源管理器")

    def _session(self, addr: int):
        key = int(addr)
        if key in self._sessions:
            return self._sessions[key]
        ses = ctypes.c_long(0)
        res = ("%s::%d::INSTR" % (self.prefix, key)).encode()
        st = self._lib.viOpen(self._rm, res, self.VI_NULL, self.VI_NULL, ctypes.byref(ses))
        self._check(st, "打开 %s" % res.decode())
        self._lib.viSetAttribute(ses, self.VI_ATTR_TMO_VALUE, 8000)
        self._sessions[key] = ses
        return ses

    def write(self, addr: int, cmd: str) -> None:
        ses = self._session(addr)
        data = (cmd + "\n").encode()
        ret = ctypes.c_uint(0)
        st = self._lib.viWrite(ses, data, len(data), ctypes.byref(ret))
        self._check(st, "发送 VISA 指令")

    def query_bytes(self, addr: int, cmd: str, timeout_ms: int = 8000) -> bytes:
        ses = self._session(addr)
        self._lib.viSetAttribute(ses, self.VI_ATTR_TMO_VALUE, int(timeout_ms))
        self.write(addr, cmd)
        buf = ctypes.create_string_buffer(16384)
        data = bytearray()
        while len(data) < 4 * 1024 * 1024:
            ret = ctypes.c_uint(0)
            st = self._lib.viRead(ses, buf, len(buf), ctypes.byref(ret))
            self._check(st, "读取 VISA 响应")
            data.extend(buf.raw[:ret.value])
            if st != 0x3FFF0006:
                return bytes(data)
            if not ret.value:
                break
        raise TransportError("VISA 返回了不完整或过长的数据")

    def query(self, addr: int, cmd: str, timeout_ms: int = 8000) -> str:
        return self.query_bytes(addr, cmd, timeout_ms).decode("ascii", "ignore").strip()

    def close(self) -> None:
        for ses in self._sessions.values():
            try:
                self._lib.viClose(ses)
            except Exception:
                pass
        self._sessions.clear()
        if self._rm.value:
            self._lib.viClose(self._rm)
            self._rm.value = 0


class LegacyGpibTransport(Transport):
    """Use the x86 driver in a separate process and keep its instrument sessions open."""

    def __init__(self, kind: str, prefix: str, timeout: int):
        self.kind = kind
        self.prefix = prefix
        self.label = ("32 位 VISA" if kind == "visa32" else "32 位 NI-488.2") + " " + prefix
        self.timeout = timeout
        self._proc = None
        self._responses = queue.Queue()

    def open(self) -> None:
        root = getattr(sys, "_MEIPASS", os.path.join(tempfile.gettempdir(), "afroce-exe-build"))
        exe = os.path.join(root, "gpib32.exe")
        if not os.path.isfile(exe):
            raise TransportError("找不到 32 位 GPIB 通信程序，请用已打包的版本")
        try:
            self._proc = subprocess.Popen(
                [exe, self.kind, self.prefix], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except OSError as exc:
            raise TransportError("无法启动 32 位 GPIB 通信程序：%s" % exc) from exc
        threading.Thread(target=self._read_responses, args=(self._proc.stdout,), daemon=True).start()
        try:
            self._response(12)
        except TransportError:
            self.close()
            raise

    def _read_responses(self, stdout) -> None:
        for line in stdout:
            self._responses.put(line)
        self._responses.put(b"")

    def _response(self, seconds: float) -> bytes:
        try:
            line = self._responses.get(timeout=seconds)
        except queue.Empty as exc:
            raise TransportError(self.label + " 等待驱动响应超时") from exc
        if not line:
            raise TransportError(self.label + " 通信程序意外退出")
        status, _, payload = line.rstrip(b"\r\n").partition(b"\t")
        data = base64.b64decode(payload)
        if status != b"OK":
            detail = data.decode("utf-8", "replace")
            dll = "visa32.dll" if self.kind == "visa32" else "gpib-32.dll"
            if dll in detail.lower() or "0xBFFF009E" in detail:
                detail = "无法加载 32 位 GPIB 驱动库。请确认已安装适配器厂商的 32 位驱动。" + detail
            raise TransportError(self.label + "：" + detail)
        return data

    def _command(self, addr: int, cmd: str, timeout_ms: int, query: bool) -> bytes:
        if not self._proc:
            raise TransportError(self.label + " 未连接")
        command = base64.b64encode((cmd + "\n").encode("ascii"))
        request = b"%s\t%d\t%d\t%s\n" % (b"Q" if query else b"W", addr, max(1, timeout_ms), command)
        try:
            self._proc.stdin.write(request)
            self._proc.stdin.flush()
        except OSError as exc:
            raise TransportError(self.label + " 无法发送指令") from exc
        try:
            return self._response(max(15, timeout_ms * 3 / 1000 + 5))
        except TransportError:
            # After an I/O failure the caller must reopen before issuing another command.
            self.close()
            raise

    def write(self, addr: int, cmd: str) -> None:
        self._command(addr, cmd, self.timeout, False)

    def query(self, addr: int, cmd: str, timeout_ms: int = 8000) -> str:
        return self.query_bytes(addr, cmd, timeout_ms).decode("ascii", "ignore").strip()

    def query_bytes(self, addr: int, cmd: str, timeout_ms: int = 8000) -> bytes:
        return self._command(addr, cmd, timeout_ms, True)

    def close(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        proc.stdout.close()


# ---------------------------------------------------------------- 探测


def list_serial_ports() -> list[dict]:
    out = []
    try:
        from serial.tools import list_ports
        for p in list_ports.comports():
            out.append({
                "port": p.device,
                "desc": (p.description or "").strip(),
                "hwid": p.hwid or "",
            })
    except Exception:
        pass
    return out


def visa_resources() -> list[str]:
    """列出 VISA 资源（只在已装 VISA 的机器上有内容）。"""
    paths = _visa_paths()
    if not paths:
        return []
    try:
        lib = ctypes.WinDLL(paths[0])
        rm = ctypes.c_long(0)
        if lib.viOpenDefaultRM(ctypes.byref(rm)) != 0:
            return []
        find = ctypes.c_long(0)
        count = ctypes.c_ulong(0)
        buf = ctypes.create_string_buffer(256)
        expr = b"GPIB?*INSTR"
        if lib.viFindRsrc(rm, expr, ctypes.byref(find), ctypes.byref(count), buf) != 0:
            lib.viClose(rm)
            return []
        out = [buf.value.decode("ascii", "ignore")]
        for _ in range(max(0, count.value - 1)):
            if lib.viFindNext(find, buf) != 0:
                break
            out.append(buf.value.decode("ascii", "ignore"))
        lib.viClose(find)
        lib.viClose(rm)
        return out
    except Exception:
        return []


def probe(cfg: dict) -> dict:
    """返回可用通信方式清单，供设置页展示。"""
    serial_ports = list_serial_ports()
    res = visa_resources()
    return {
        "serial": serial_ports,
        "visa": {"available": visa_available(), "resources": res},
        "tcp": True,
        "sim": True,
        "suggest": _suggest(cfg or {}, serial_ports, res),
    }


def _suggest(cfg: dict, serial_ports: list[dict], res: list[str]) -> str:
    want = (cfg or {}).get("transport") or "auto"
    if want != "auto":
        return want
    if res:
        return "visa"
    for p in serial_ports:
        if re.search(r"GPIB|Prologix|USB-SERIAL|CH340|FTDI", p["desc"] + " " + p["hwid"], re.I):
            return "serial"
    return "sim"


def _gpib_like(ports: list[dict]) -> list[dict]:
    return [p for p in ports if re.search(r"GPIB|Prologix|USB-SERIAL|CH340|CH341|FTDI|CP210", (p.get("desc") or "") + " " + (p.get("hwid") or ""), re.I)]


def create(cfg: dict) -> Transport:
    """按配置建传输层；auto 时按 visa → serial → tcp 顺序尝试。

    合规改动：连不上真仪器时**不再静默降级为模拟仪器**。
    _allow_sim 只能由服务端（desktop/api.py）在「服务器本机 + 显式演示请求」时置位，
    前端传参不算数。这样模拟数据不可能在无人知晓的情况下混进正式校准记录。
    """
    cfg = cfg or {}
    want = cfg.get("transport") or "auto"
    timeout = int(cfg.get("timeout") or 8000)
    allow_sim = bool(cfg.get("_allow_sim"))

    if want == "sim":
        if not allow_sim:
            raise TransportError("模拟演示只能在服务器本机的主程序里开启")
        return SimTransport()

    if want == "auto":
        if visa_available():
            try:
                t = _build("visa", cfg, timeout)
                t.open()
                return t
            except Exception:
                pass
        ports = list_serial_ports()
        cand = [p for p in ports if p["port"] == cfg.get("serialPort")] if cfg.get("serialPort") else _gpib_like(ports)
        if cand:
            c2 = dict(cfg)
            c2["serialPort"] = cand[0]["port"]
            try:
                t = _build("serial", c2, timeout)
                t.open()
                return t
            except Exception:
                pass
        if (cfg.get("tcpHost") or "").strip():
            try:
                t = _build("tcp", cfg, timeout)
                t.open()
                return t
            except Exception:
                pass
        if allow_sim:
            return SimTransport()
        raise TransportError(
            "没有连上 GPIB 仪器（VISA / 串口 / 网口都不可用）。"
            "正式测量请检查接口设置；只有服务器本机主程序可显式开启演示模式。"
        )

    t = _build(want, cfg, timeout)
    t.open()
    return t


def _build(kind: str, cfg: dict, timeout: int) -> Transport:
    if kind == "visa":
        t = VisaTransport(cfg.get("visaPrefix") or "GPIB0")
    elif kind in ("visa32", "ni48832"):
        t = LegacyGpibTransport(kind, cfg.get("visaPrefix") or "GPIB0", timeout)
    elif kind == "serial":
        port = (cfg.get("serialPort") or "").strip()
        if not port:
            raise TransportError("未选择串口（请在接口设置里选 USB-GPIB 适配器的 COM 口）")
        t = SerialTransport(port, int(cfg.get("baud") or 115200))
    elif kind == "tcp":
        host = (cfg.get("tcpHost") or "").strip()
        if not host:
            raise TransportError("未填写网关地址")
        t = TcpTransport(host, int(cfg.get("tcpPort") or 5025))
    else:
        raise TransportError("未知通信方式：" + kind)
    return t
