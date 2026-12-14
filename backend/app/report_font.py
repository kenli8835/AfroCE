"""查找可随 PDF 嵌入的中文字体。系统未提供中文字体时使用离线包字体。"""
from __future__ import annotations

import os
import sys
from pathlib import Path

FONT_ENV = "AFROCE_PDF_FONT"

_CANDIDATE_NAMES = (
    "Deng.ttf",
    "Dengl.ttf",
    "simhei.ttf",
    "simkai.ttf",
    "simfang.ttf",
    "msyh.ttf",
    "simsun.ttf",
    "msyh.ttc",
    "simsun.ttc",
)

_CACHED: Path | None = None


class ReportFontMissingError(RuntimeError):
    """系统里没有可嵌入的中文 TrueType 字体。"""


def _font_dir() -> Path:
    return Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"


def font_candidates() -> list[Path]:
    out: list[Path] = []
    override = os.environ.get(FONT_ENV, "").strip()
    if override:
        out.append(Path(override))
    base = _font_dir()
    out.extend(base / name for name in _CANDIDATE_NAMES)
    if getattr(sys, "frozen", False):
        out.append(Path(sys.executable).resolve().parent / "fonts" / "SourceHanSansSC-Regular.otf")
    return out


def resolve_report_font() -> Path:
    """返回可用于 fpdf2 的字体文件路径；找不到时抛 ReportFontMissingError。"""
    global _CACHED
    if _CACHED is not None and _CACHED.is_file():
        return _CACHED
    override = os.environ.get(FONT_ENV, "").strip()
    for path in font_candidates():
        if path.is_file() and path.suffix.lower() in {".ttf", ".otf", ".ttc"}:
            _CACHED = path
            return path
    hint = f"（当前环境变量 {FONT_ENV}={override}）" if override else ""
    raise ReportFontMissingError(
        "未找到可嵌入的中文 TrueType 字体" + hint + "；请确认系统字体目录存在 Deng.ttf 或 simhei.ttf，"
        f"或设置环境变量 {FONT_ENV} 指向中文 .ttf、.otf 或 .ttc 文件"
    )
