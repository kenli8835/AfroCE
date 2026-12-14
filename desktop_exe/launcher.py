"""AfroCE 独立桌面入口：内嵌 FastAPI 本机服务 + WebView2 桌面窗口。"""
from __future__ import annotations

import argparse
import base64
import binascii
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, Request, build_opener

APP_TITLE = "AfroCE"
_APP_METADATA = (Path(sys._MEIPASS) / "app_meta" if getattr(sys, "frozen", False)
                 else Path(__file__).resolve().parents[1]) / "package.json"
_APP_INFO = json.loads(_APP_METADATA.read_text(encoding="utf-8"))
APP_VERSION = _APP_INFO["version"]
APP_WINDOW_TITLE = f"{APP_TITLE} v{APP_VERSION}"
MUTEX_NAME = "Local\\AfroCE-Desktop-v3"

_MUTEX_HANDLE: int | None = None
_DEVNULL_STREAM = None


def _ensure_stdio() -> None:
    """--windowed 无控制台模式下 stdout/stderr 为 None，重定向到 devnull 避免库写入崩溃。"""
    global _DEVNULL_STREAM
    if sys.stdout is None or sys.stderr is None:
        _DEVNULL_STREAM = open(os.devnull, "w", encoding="utf-8")
        if sys.stdout is None:
            sys.stdout = _DEVNULL_STREAM
        if sys.stderr is None:
            sys.stderr = _DEVNULL_STREAM


def _enable_dpi_awareness() -> None:
    if os.name != "nt":
        return
    try:
        user32 = ctypes.windll.user32
        user32.SetProcessDpiAwarenessContext.argtypes = [wintypes.HANDLE]
        user32.SetProcessDpiAwarenessContext.restype = wintypes.BOOL
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        if user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
            return
    except Exception:
        pass
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        pass


def _resolve_roots() -> tuple[Path, Path]:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        bundle_root = Path(getattr(sys, "_MEIPASS"))
        return bundle_root / "web_dist", bundle_root
    project_root = Path(__file__).resolve().parents[1]
    return project_root / "dist", project_root


def _ensure_backend_on_path(project_or_bundle_root: Path) -> None:
    backend_dir = project_or_bundle_root / "backend"
    for candidate in (backend_dir, project_or_bundle_root):
        s = str(candidate)
        if candidate.is_dir() and s not in sys.path:
            sys.path.insert(0, s)


def acquire_single_instance(mutex_name: str = MUTEX_NAME) -> bool:
    """单实例命名互斥体；已存在实例时返回 False。"""
    global _MUTEX_HANDLE
    if os.name != "nt":
        return True
    try:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateMutexW.restype = wintypes.HANDLE
        k32.CreateMutexW.argtypes = [wintypes.LPCVOID, wintypes.BOOL, wintypes.LPCWSTR]
        handle = k32.CreateMutexW(None, False, mutex_name)
        if not handle:
            return True
        if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
            k32.CloseHandle(handle)
            return False
        _MUTEX_HANDLE = handle
        return True
    except Exception:
        return True


def release_single_instance() -> None:
    global _MUTEX_HANDLE
    if os.name != "nt" or not _MUTEX_HANDLE:
        return
    try:
        ctypes.windll.kernel32.CloseHandle(_MUTEX_HANDLE)
    except Exception:
        pass
    _MUTEX_HANDLE = None


def focus_existing_window(title_keyword: str = APP_TITLE) -> bool:
    """将已运行的同名窗口恢复并置顶。"""
    if os.name != "nt":
        return False
    try:
        user32 = ctypes.windll.user32
        hits: list[int] = []
        cb_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def _enum_cb(hwnd: int, _lparam: int) -> bool:
            if user32.IsWindowVisible(hwnd):
                length = user32.GetWindowTextLengthW(hwnd)
                if length > 0:
                    buf = ctypes.create_unicode_buffer(length + 1)
                    user32.GetWindowTextW(hwnd, buf, length + 1)
                    if title_keyword in buf.value:
                        hits.append(hwnd)
            return True

        user32.EnumWindows(cb_type(_enum_cb), 0)
        if not hits:
            return False
        hwnd = hits[0]
        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
        try:
            user32.AllowSetForegroundWindow(-1)
        except Exception:
            pass
        k32 = ctypes.windll.kernel32
        fg = user32.GetForegroundWindow()
        tid_fg = user32.GetWindowThreadProcessId(fg, 0)
        tid_me = k32.GetCurrentThreadId()
        attached = bool(tid_fg and tid_fg != tid_me and user32.AttachThreadInput(tid_fg, tid_me, True))
        try:
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
            user32.SetFocus(hwnd)
        finally:
            if attached:
                user32.AttachThreadInput(tid_fg, tid_me, False)
        return True
    except Exception:
        return False


def _apply_window_icon(ico_path: Path, title: str = APP_WINDOW_TITLE) -> None:
    if os.name != "nt" or not ico_path.is_file():
        return
    try:
        user32 = ctypes.windll.user32
        hwnd = user32.FindWindowW(None, title)
        if not hwnd:
            return
        # IMAGE_ICON = 1, LR_LOADFROMFILE = 0x0010, LR_DEFAULTSIZE = 0x0040
        h_small = user32.LoadImageW(None, str(ico_path), 1, 16, 16, 0x0010)
        h_big = user32.LoadImageW(None, str(ico_path), 1, 32, 32, 0x0010)
        # WM_SETICON = 0x0080 (0=ICON_SMALL, 1=ICON_BIG)
        if h_small:
            user32.SendMessageW(hwnd, 0x0080, 0, h_small)
        if h_big:
            user32.SendMessageW(hwnd, 0x0080, 1, h_big)
    except Exception:
        pass


def pick_free_port(host: str = "127.0.0.1", requested_port: int = 0) -> tuple[socket.socket, int]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((host, requested_port))
    sock.listen(128)
    sock.setblocking(False)
    actual_port = int(sock.getsockname()[1])
    return sock, actual_port


def wait_server_ready(base_url: str, timeout_s: float = 10.0) -> None:
    opener = build_opener(ProxyHandler({}))
    deadline = time.monotonic() + timeout_s
    health_url = f"{base_url}/api/v1/health"
    while time.monotonic() < deadline:
        try:
            req = Request(health_url, method="GET")
            with opener.open(req, timeout=0.5) as resp:
                if resp.status == 200:
                    return
        except (OSError, URLError):
            time.sleep(0.03)
    raise TimeoutError(f"内嵌 FastAPI 服务在 {timeout_s}s 内未就绪：{health_url}")


class EmbeddedServer:
    """托管内嵌 FastAPI + Uvicorn 后台线程，确保关闭时释放端口。"""

    def __init__(
        self,
        dist_dir: Path,
        host: str = "127.0.0.1",
        port: int = 0,
        db_path: Path | None = None,
        simulation_enabled: bool = False,
    ) -> None:
        import uvicorn
        from app.main import create_app

        self.host = host
        self._sock, self.port = pick_free_port(host, port)
        self.base_url = f"http://{self.host}:{self.port}"
        app = create_app(dist_dir=dist_dir, db_path=db_path, simulation_enabled=simulation_enabled)
        config = uvicorn.Config(
            app,
            host=self.host,
            port=self.port,
            log_config=None,
            access_log=False,
        )
        self._server = uvicorn.Server(config)
        self._server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
        self._thread = threading.Thread(
            target=self._run,
            name="afroce-fastapi-server",
            daemon=True,
        )

    def _run(self) -> None:
        self._server.run(sockets=[self._sock])

    def start(self, timeout_s: float = 10.0) -> None:
        self._thread.start()
        wait_server_ready(self.base_url, timeout_s=timeout_s)

    def request_stop(self) -> None:
        self._server.should_exit = True

    def stop(self, timeout_s: float = 5.0) -> None:
        self.request_stop()
        self._thread.join(timeout=timeout_s)
        try:
            self._sock.close()
        except OSError:
            pass


def _find_window_handle(title: str) -> int:
    handle = ctypes.windll.user32.FindWindowW(None, title)
    return int(handle or 0)


def _pick_file_dialog(
    *,
    mode: str,
    default_name: str = "",
    title: str = "选择文件",
    file_filter: str = "所有文件 (*.*)\0*.*\0\0",
    def_ext: str = "",
    initial_dir: Path | None = None,
) -> str | None:
    """弹系统原生文件保存/打开对话框；支持 lpstrInitialDir 直接定位初始目录。"""

    class OpenFileNameW(ctypes.Structure):
        _fields_ = [
            ("lStructSize", wintypes.DWORD),
            ("hwndOwner", wintypes.HWND),
            ("hInstance", wintypes.HINSTANCE),
            ("lpstrFilter", wintypes.LPCWSTR),
            ("lpstrCustomFilter", wintypes.LPWSTR),
            ("nMaxCustFilter", wintypes.DWORD),
            ("nFilterIndex", wintypes.DWORD),
            ("lpstrFile", wintypes.LPWSTR),
            ("nMaxFile", wintypes.DWORD),
            ("lpstrFileTitle", wintypes.LPWSTR),
            ("nMaxFileTitle", wintypes.DWORD),
            ("lpstrInitialDir", wintypes.LPCWSTR),
            ("lpstrTitle", wintypes.LPCWSTR),
            ("Flags", wintypes.DWORD),
            ("nFileOffset", wintypes.WORD),
            ("nFileExtension", wintypes.WORD),
            ("lpstrDefExt", wintypes.LPCWSTR),
            ("lCustData", wintypes.LPARAM),
            ("lpfnHook", wintypes.LPVOID),
            ("lpTemplateName", wintypes.LPCWSTR),
            ("pvReserved", wintypes.LPVOID),
            ("dwReserved", wintypes.DWORD),
            ("FlagsEx", wintypes.DWORD),
        ]

    ofn_overwrite_prompt = 0x00000002
    ofn_no_changedir = 0x00000008
    ofn_path_must_exist = 0x00001000
    ofn_file_must_exist = 0x00001000
    ofn_explorer = 0x00080000

    buffer = ctypes.create_unicode_buffer(default_name, 4096)
    ofn = OpenFileNameW()
    ofn.lStructSize = ctypes.sizeof(OpenFileNameW)
    ofn.hwndOwner = _find_window_handle(APP_WINDOW_TITLE)
    ofn.lpstrFilter = file_filter
    ofn.lpstrFile = ctypes.cast(buffer, wintypes.LPWSTR)
    ofn.nMaxFile = len(buffer)
    if initial_dir is not None:
        try:
            initial_dir.mkdir(parents=True, exist_ok=True)
            ofn.lpstrInitialDir = str(initial_dir.resolve())
        except OSError:
            pass
    ofn.lpstrTitle = title
    if def_ext:
        ofn.lpstrDefExt = def_ext
    if mode == "open":
        ofn.Flags = ofn_path_must_exist | ofn_file_must_exist | ofn_no_changedir | ofn_explorer
        ok = ctypes.windll.comdlg32.GetOpenFileNameW(ctypes.byref(ofn))
    else:
        ofn.Flags = ofn_overwrite_prompt | ofn_path_must_exist | ofn_no_changedir | ofn_explorer
        ok = ctypes.windll.comdlg32.GetSaveFileNameW(ctypes.byref(ofn))
    if not ok:
        return None
    chosen = buffer.value.strip()
    return chosen or None


def _pick_pdf_save_path(default_name: str, ext: str = "pdf") -> str | None:
    """弹系统「另存为」对话框挑 PDF 落地路径；用户取消返回 None。

    用 comdlg32.GetSaveFileNameW 而不是 pywebview 的对话框：js_api 运行在
    WebView 的调用线程上，原生对话框不依赖 GUI 线程的消息循环，不会被卡住。
    """
    return _pick_file_dialog(
        mode="save",
        default_name=default_name,
        title="导出档案文件",
        file_filter=f"{ext.upper()} 文件 (*.{ext})\0*.{ext}\0\0",
        def_ext=ext,
    )


def _resolve_configure_profile_dir(kind: str) -> Path:
    from backend.app.curve_files import resolve_curve_root

    override = os.environ.get("AFROCE_DB_PATH", "").strip()
    root = resolve_curve_root(Path(override) if override else None)
    sub = "spe" if kind == "spectrum" else "rec"
    folder = root / "configures" / sub
    folder.mkdir(parents=True, exist_ok=True)
    return folder


class ReportSaveBridge:
    """pywebview js_api：把报告 PDF 字节写到用户选的路径。

    AFROCE_PDF_SAVE_DIR / AFROCE_PDF_SAVE_MODE 只给自动化验收用：指定目录时跳过
    对话框直接落盘，mode=cancel/error 用来复现「用户取消」和「写入失败」。
    """

    def save_configure_profile(self, kind: str, file_name: str, text_content: str) -> dict[str, str]:
        """导出 SPE/REC 方案文件：默认直接定位到 configures/spe 或 configures/rec。"""
        norm_kind = "spectrum" if kind == "spectrum" else "receiver"
        is_spe = norm_kind == "spectrum"
        tag = "SPE" if is_spe else "REC"
        ext_pattern = "*.spe.afroce.json" if is_spe else "*.rec.afroce.json"
        suffix = ".spe.afroce.json" if is_spe else ".rec.afroce.json"
        try:
            folder = _resolve_configure_profile_dir(norm_kind)
            picked = _pick_file_dialog(
                mode="save",
                default_name=file_name,
                title=f"导出 {tag} 配置文件",
                file_filter=f"{tag} 配置文件 ({ext_pattern})\0{ext_pattern}\0JSON 文件 (*.json)\0*.json\0\0",
                def_ext="json",
                initial_dir=folder,
            )
            if not picked:
                return {"status": "cancelled"}
            path = Path(picked)
            if not path.name.lower().endswith(".json"):
                path = Path(str(path) + suffix)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text_content, encoding="utf-8")
            return {"status": "saved", "path": str(path)}
        except OSError as exc:
            return {"status": "error", "message": str(exc)}

    def pick_configure_profile(self, kind: str) -> dict[str, str]:
        """导入 SPE/REC 方案文件：默认直接定位到 configures/spe 或 configures/rec。"""
        norm_kind = "spectrum" if kind == "spectrum" else "receiver"
        is_spe = norm_kind == "spectrum"
        tag = "SPE" if is_spe else "REC"
        ext_pattern = "*.spe.afroce.json" if is_spe else "*.rec.afroce.json"
        try:
            folder = _resolve_configure_profile_dir(norm_kind)
            picked = _pick_file_dialog(
                mode="open",
                title=f"导入 {tag} 配置文件",
                file_filter=f"{tag} 配置文件 ({ext_pattern})\0{ext_pattern}\0JSON 文件 (*.json)\0*.json\0\0",
                initial_dir=folder,
            )
            if not picked:
                return {"status": "cancelled"}
            path = Path(picked)
            content = path.read_text(encoding="utf-8")
            return {"status": "picked", "path": str(path), "name": path.name, "content": content}
        except OSError as exc:
            return {"status": "error", "message": str(exc)}

    def save_archive_export(self, file_name: str, data_base64: str) -> dict[str, str]:
        ext = Path(file_name).suffix.lower()
        if ext not in {".pdf", ".png", ".zip", ".xlsx", ".docx", ".csv", ".json", ".txt", ".tab"}:
            return {"status": "error", "message": "不支持的导出格式"}
        stem = Path(_sanitize_pdf_name(Path(file_name).stem)).stem
        try:
            payload = base64.b64decode(data_base64, validate=True)
            if not payload or len(payload) > 128 * 1024 * 1024:
                raise ValueError("文件为空或过大")
            magic = {".pdf": b"%PDF", ".png": b"\x89PNG", ".zip": b"PK", ".xlsx": b"PK", ".docx": b"PK"}.get(ext)
            if magic and not payload.startswith(magic):
                raise ValueError("文件内容与扩展名不符")
            auto_dir = os.environ.get("AFROCE_PDF_SAVE_DIR", "").strip()
            if os.environ.get("AFROCE_PDF_SAVE_MODE") == "cancel":
                return {"status": "cancelled"}
            if os.environ.get("AFROCE_PDF_SAVE_MODE") == "error":
                raise OSError("测试写入失败")
            if auto_dir:
                path = _unique_path(Path(auto_dir) / (stem + ext))
            else:
                picked = _pick_pdf_save_path(stem + ext, ext[1:])
                if not picked:
                    return {"status": "cancelled"}
                path = Path(picked)
                if path.suffix.lower() != ext:
                    path = _unique_path(path.with_suffix(ext))
                    auto_dir = "exclusive"
            with path.open("xb" if auto_dir else "wb") as output:
                output.write(payload)
        except (OSError, ValueError, binascii.Error) as exc:
            return {"status": "error", "message": str(exc)}
        return {"status": "saved", "path": str(path)}

    def save_report_pdf(self, file_name: str, data_base64: str) -> dict[str, str]:
        safe_name = _sanitize_pdf_name(file_name)
        try:
            payload = base64.b64decode(data_base64, validate=True)
        except (binascii.Error, ValueError, TypeError):
            return {"status": "error", "message": "报告数据损坏，无法解码"}
        if not payload.startswith(b"%PDF"):
            return {"status": "error", "message": "报告数据不是有效的 PDF"}

        mode = os.environ.get("AFROCE_PDF_SAVE_MODE", "").strip().lower()
        if mode == "cancel":
            return {"status": "cancelled"}
        if mode == "error":
            return {"status": "error", "message": "写入 PDF 失败：目标磁盘不可写（验收注入）"}

        auto_dir = os.environ.get("AFROCE_PDF_SAVE_DIR", "").strip()
        write_mode = "xb"
        if auto_dir:
            target = Path(auto_dir) / safe_name
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                return {"status": "error", "message": f"写入 PDF 失败：{exc.strerror or exc}"}
        else:
            chosen = _pick_pdf_save_path(safe_name)
            if not chosen:
                return {"status": "cancelled"}
            target = Path(chosen)
            if target.suffix.lower() == ".pdf":
                write_mode = "wb"  # 对话框已对这个确切路径确认覆盖。
            else:
                target = target.with_suffix(".pdf")

        try:
            if write_mode == "xb":
                target = _unique_path(target)
            with target.open(write_mode) as output:
                output.write(payload)
        except OSError as exc:
            return {"status": "error", "message": f"写入 PDF 失败：{exc.strerror or exc}"}
        return {"status": "saved", "path": str(target)}


def _sanitize_pdf_name(file_name: str) -> str:
    stem = Path(str(file_name or "")).name.strip() or "模拟测试报告.pdf"
    for ch in '<>:"/\\|?*':
        stem = stem.replace(ch, "")
    stem = stem.strip() or "模拟测试报告.pdf"
    if not stem.lower().endswith(".pdf"):
        stem = f"{stem}.pdf"
    return stem


def _unique_path(target: Path) -> Path:
    if not target.exists():
        return target
    for index in range(1, 1000):
        candidate = target.with_name(f"{target.stem}-{index}{target.suffix}")
        if not candidate.exists():
            return candidate
    return target


def _resolve_webview_storage() -> str:
    override = os.environ.get("AFROCE_WEBVIEW_STORAGE", "").strip()
    if override:
        path = Path(override)
    else:
        local_app = os.environ.get("LOCALAPPDATA") or str(Path.home())
        path = Path(local_app) / "AfroCE" / "webview2"
    path.mkdir(parents=True, exist_ok=True)
    return str(path)


def _offline_runtime(app_directory: Path) -> Path | None:
    runtime = app_directory / "WebView2Runtime"
    if not (app_directory / "offline-release.json").is_file() and not runtime.exists():
        return None
    if not (runtime / "msedgewebview2.exe").is_file() or not (runtime / "msedge.dll").is_file():
        raise RuntimeError("固定版 WebView2 目录不完整。请将整个离线包解压到本机磁盘后重试。")
    if os.name == "nt" and sys.getwindowsversion().build < 22000:
        # Windows 10 unpackaged WebView2 renderers run in an AppContainer.
        icacls = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "icacls.exe"
        result = subprocess.run(
            [str(icacls), str(runtime), "/grant", "*S-1-15-2-2:(OI)(CI)(RX)", "*S-1-15-2-1:(OI)(CI)(RX)"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW, check=False,
        )
        if result.returncode:
            raise RuntimeError("无法准备 WebView2 运行环境。请将整个离线包解压到自己有写权限的本机目录后重试。")
    return runtime


def _resolve_window_state_path() -> Path:
    local_app = os.environ.get("LOCALAPPDATA") or str(Path.home())
    folder = Path(local_app) / "AfroCE"
    folder.mkdir(parents=True, exist_ok=True)
    return folder / "window_state.json"


def _load_window_state() -> dict[str, int | bool]:
    try:
        raw = json.loads(_resolve_window_state_path().read_text(encoding="utf-8"))
        w = max(1120, min(3840, int(raw.get("width", 1440))))
        h = max(720, min(2160, int(raw.get("height", 960))))
        out: dict[str, int | bool] = {"width": w, "height": h}
        if isinstance(raw.get("x"), int) and isinstance(raw.get("y"), int):
            if -200 <= raw["x"] <= 3400 and -50 <= raw["y"] <= 1800:
                out["x"] = raw["x"]
                out["y"] = raw["y"]
        if isinstance(raw.get("maximized"), bool):
            out["maximized"] = raw["maximized"]
        return out
    except Exception:
        return {"width": 1440, "height": 960}


def _save_window_state(window) -> None:
    try:
        maximized = False
        if os.name == "nt":
            hwnd = _find_window_handle(APP_WINDOW_TITLE)
            if hwnd:
                maximized = bool(ctypes.windll.user32.IsZoomed(hwnd))
        state: dict[str, int | bool] = {"maximized": maximized}
        if not maximized:
            w = int(getattr(window, "width", 1440) or 1440)
            h = int(getattr(window, "height", 960) or 960)
            x = getattr(window, "x", None)
            y = getattr(window, "y", None)
            state["width"] = max(1120, min(3840, w))
            state["height"] = max(720, min(2160, h))
            if isinstance(x, int) and isinstance(y, int):
                state["x"] = x
                state["y"] = y
        else:
            prev = _load_window_state()
            state["width"] = int(prev.get("width", 1440))
            state["height"] = int(prev.get("height", 960))
            if "x" in prev and "y" in prev:
                state["x"] = int(prev["x"])
                state["y"] = int(prev["y"])
        _resolve_window_state_path().write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass


def run_desktop_window(base_url: str, ico_path: Path, cdp_port: int | None = None) -> None:
    import webview

    if getattr(sys, "frozen", False):
        runtime = _offline_runtime(Path(sys.executable).resolve().parent)
        if runtime is not None:
            os.environ["WEBVIEW2_BROWSER_EXECUTABLE_FOLDER"] = str(runtime)
            webview.settings["WEBVIEW2_RUNTIME_PATH"] = str(runtime)

    if cdp_port is not None:
        webview.settings["REMOTE_DEBUGGING_PORT"] = cdp_port

    storage_dir = _resolve_webview_storage()
    win_state = _load_window_state()
    window = webview.create_window(
        APP_WINDOW_TITLE,
        f"{base_url}/",
        width=int(win_state.get("width", 1440)),
        height=int(win_state.get("height", 960)),
        x=int(win_state["x"]) if "x" in win_state else None,
        y=int(win_state["y"]) if "y" in win_state else None,
        min_size=(1120, 720),
        resizable=True,
        maximized=bool(win_state.get("maximized", False)),
        text_select=True,
        js_api=ReportSaveBridge(),
    )

    def on_shown() -> None:
        _apply_window_icon(ico_path)

    def on_closing() -> None:
        _save_window_state(window)

    window.events.shown += on_shown
    window.events.closing += on_closing

    webview.start(
        None,
        gui="edgechromium",
        private_mode=False,
        storage_path=storage_dir,
        debug=False,
    )


def main(argv: list[str] | None = None) -> int:
    _ensure_stdio()
    _enable_dpi_awareness()

    parser = argparse.ArgumentParser(description=APP_TITLE)
    parser.add_argument("--headless", action="store_true", help="仅启动本机服务而不打开桌面窗口")
    parser.add_argument("--port", type=int, default=0, help="监听端口（默认 0 自动分配空闲端口）")
    parser.add_argument("--cdp-port", type=int, default=0, help="WebView2 远程调试端口（仅自动化验收用）")
    parser.add_argument("--no-single-instance", action="store_true", help="跳过单实例互斥检查（仅测试用）")
    parser.add_argument("--db-path", default="", help="独立 SQLite 模拟记录库路径")
    parser.add_argument("--simulation", action="store_true", help="启用离线/模拟预扫模式（需配合 --db-path）")
    args = parser.parse_args(argv)
    if args.simulation and not args.db_path:
        parser.error("--simulation requires a separate --db-path")

    if not args.no_single_instance and not acquire_single_instance():
        if not focus_existing_window(APP_WINDOW_TITLE):
            focus_existing_window(APP_TITLE)
        return 0

    dist_dir, bundle_root = _resolve_roots()
    _ensure_backend_on_path(bundle_root)
    ico_path = bundle_root / "desktop_exe" / "brand.ico"
    db_path = Path(args.db_path) if args.db_path else None

    server = EmbeddedServer(dist_dir=dist_dir, host="127.0.0.1", port=args.port, db_path=db_path, simulation_enabled=args.simulation)
    try:
        server.start(timeout_s=12.0)
        if args.headless:
            print(f"READY {server.base_url}", flush=True)
            try:
                while True:
                    time.sleep(0.25)
            except KeyboardInterrupt:
                return 0
        else:
            try:
                run_desktop_window(server.base_url, ico_path, cdp_port=args.cdp_port or None)
            except (OSError, RuntimeError) as exc:
                if os.name != "nt":
                    raise
                ctypes.windll.user32.MessageBoxW(None, str(exc), APP_TITLE, 0x10)
                return 1
            return 0
    finally:
        server.stop(timeout_s=5.0)
        release_single_instance()


if __name__ == "__main__":
    raise SystemExit(main())
