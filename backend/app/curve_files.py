"""Standalone .lmt (Limit) and .fct (Factor) INI+table file storage."""
from __future__ import annotations

import os
from pathlib import Path
import re
import sys

from .workbench_config import CurveEntry, normalize_phase

LIMIT_EXT = ".lmt"
FACTOR_EXT = ".fct"

_LIMIT_KINDS = ("QP+AVG", "QP", "AVG", "PK")
_FACTOR_KINDS = ("LISN", "线缆", "限幅器", "放大器", "滤波器", "其他")
_RE_SUFFIX_QP = re.compile(r"[\s_\-\(（]*(?:QUASI[\s\-]?PEAK|QP)[\)）\.\s]*$", re.I)
_RE_SUFFIX_AVG = re.compile(r"[\s_\-\(（]*(?:AVERAGE|AVG|AVE|AV)[\)）\.\s]*$", re.I)
_RE_SUFFIX_PK = re.compile(r"[\s_\-\(（]*(?:PEAK|PK)[\)）\.\s]*$", re.I)
_RE_INFIX_DET = re.compile(r"(?i)(?:^|(?<=[\s_\-\(（]))(QUASI[\s\-]?PEAK|QP|AVERAGE|AVG|AVE|AV)(?=$|[\s_\-\)）\.])")


def resolve_curve_root(db_path: Path | None) -> Path:
    """Resolve the portable root directory that holds `limits/` and `factors/`."""
    if configured := os.environ.get("AFROCE_CURVE_ROOT", "").strip():
        return Path(configured).resolve()
    if db_path is not None:
        return db_path.resolve().parent
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parents[2]


def _safe_stem(name: str, fallback: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", str(name or "").strip()).strip(" .")
    if not cleaned or re.fullmatch(r"(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?", cleaned, re.I):
        cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", fallback).strip(" .") or "curve"
    return cleaned[:96]


def _fmt_freq(value: float) -> str:
    return f"{float(value):.6f}".rstrip("0").rstrip(".") or "0"


def _fmt_db(value: float) -> str:
    return f"{float(value):.3f}".rstrip("0").rstrip(".") or "0"


def serialize_curve(entry: CurveEntry, is_limit: bool) -> str:
    """Serialize a CurveEntry into INI+table UTF-8 text (.lmt or .fct)."""
    section = "AfroCE-Limit" if is_limit else "AfroCE-Factor"
    lines = [
        f"[{section}]",
        f"id={entry.id}",
        f"name={entry.name}",
        f"kind={entry.kind}",
        f"interpolation={entry.interpolation}",
    ]
    if not is_limit and entry.phase:
        lines.append(f"phase={entry.phase}")
    if not is_limit and entry.kind == "LISN":
        lines.append(f"lisnControl={entry.lisnControl}")
        lines.append(f"lisnAuto={'true' if entry.lisnAuto else 'false'}")
    if entry.category:
        lines.append(f"category={entry.category}")
    if entry.source:
        lines.append(f"source={entry.source}")
    if entry.updatedAt:
        lines.append(f"updatedAt={entry.updatedAt}")

    if is_limit and entry.avgPoints:
        lines.append("")
        lines.append("[Data:QP]")
        lines.append("# Frequency(MHz), Limit(dBuV)")
        for freq, db in entry.points:
            lines.append(f"{_fmt_freq(freq)}, {_fmt_db(db)}")
        lines.append("")
        lines.append("[Data:AVG]")
        lines.append("# Frequency(MHz), Limit(dBuV)")
        for freq, db in entry.avgPoints:
            lines.append(f"{_fmt_freq(freq)}, {_fmt_db(db)}")
    elif not is_limit and entry.linePoints:
        for phase, pts in entry.linePoints.items():
            lines.append("")
            lines.append(f"[Data:{phase}]")
            lines.append("# Frequency(MHz), Factor(dB)")
            for freq, db in pts:
                lines.append(f"{_fmt_freq(freq)}, {_fmt_db(db)}")
    else:
        col_lbl = "Limit(dBuV)" if is_limit else "Factor(dB)"
        lines.append("")
        lines.append("[Data]")
        lines.append(f"# Frequency(MHz), {col_lbl}")
        for freq, db in entry.points:
            lines.append(f"{_fmt_freq(freq)}, {_fmt_db(db)}")
    lines.append("")
    return "\n".join(lines)


def _parse_point_line(line: str) -> tuple[float, float] | None:
    parts = [p for p in re.split(r"[\s,;]+", line.strip()) if p]
    if len(parts) < 2:
        return None
    try:
        return (float(parts[0]), float(parts[1]))
    except ValueError:
        return None


def parse_curve_text(text: str, *, is_limit: bool, fallback_name: str) -> CurveEntry:
    """Parse an INI+table .lmt or .fct text (also tolerates bare headerless tables)."""
    meta: dict[str, str] = {}
    section = ""
    points: list[tuple[float, float]] = []
    qp_points: list[tuple[float, float]] = []
    avg_points: list[tuple[float, float]] = []
    line_points: dict[str, list[tuple[float, float]]] = {}

    for raw_line in text.lstrip("\ufeff").splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#") or stripped.startswith(";"):
            continue
        if stripped.startswith("[") and stripped.endswith("]"):
            section = stripped[1:-1].strip()
            continue
        low = section.lower()
        if low in ("afroce-limit", "afroce-factor", "meta", "header"):
            if "=" in stripped:
                k, v = stripped.split("=", 1)
                meta[k.strip()] = v.strip()
            continue
        if low.startswith("data:"):
            sub = section.split(":", 1)[1].strip()
            pt = _parse_point_line(stripped)
            if pt is not None and sub:
                if is_limit:
                    sub_u = sub.upper()
                    if sub_u in ("AVG", "AV", "AVERAGE", "B", "LIMITB"):
                        avg_points.append(pt)
                    else:
                        qp_points.append(pt)
                else:
                    phase = normalize_phase(sub)
                    if phase:
                        line_points.setdefault(phase, []).append(pt)
            continue
        # [Data] or headerless plain frequency/value table
        if "=" in stripped and not section:
            k, v = stripped.split("=", 1)
            meta[k.strip()] = v.strip()
            continue
        pt = _parse_point_line(stripped)
        if pt is not None:
            points.append(pt)

    name = meta.get("name") or fallback_name
    cid = meta.get("id") or f"{'lim' if is_limit else 'fac'}_{_safe_stem(fallback_name, 'item')}"
    default_kind = "QP" if is_limit else ("LISN" if line_points else "线缆")
    raw_kind = meta.get("kind") or default_kind
    valid_kinds = _LIMIT_KINDS if is_limit else _FACTOR_KINDS
    kind = raw_kind if raw_kind in valid_kinds else default_kind
    interp = meta.get("interpolation", "LOG").upper()
    if interp not in ("LOG", "LIN"):
        interp = "LOG"

    resolved_points = qp_points or points if is_limit else (points if not line_points else next(iter(line_points.values()), []))
    if is_limit and avg_points and resolved_points:
        kind = "QP+AVG"
    elif is_limit and kind == "QP+AVG" and not avg_points:
        kind = "QP"

    payload: dict[str, object] = {
        "id": cid,
        "name": name,
        "kind": kind,
        "interpolation": interp,
        "phase": meta.get("phase", ""),
        "points": resolved_points,
        "category": meta.get("category", ""),
        "source": meta.get("source", ""),
        "updatedAt": meta.get("updatedAt", ""),
    }
    if is_limit and avg_points:
        payload["avgPoints"] = avg_points
    if not is_limit and line_points:
        payload["kind"] = "LISN"
        payload["linePoints"] = line_points
        if meta.get("lisnControl"):
            payload["lisnControl"] = meta["lisnControl"]
        payload["lisnAuto"] = meta.get("lisnAuto", "").lower() in ("1", "true", "yes", "on")
    return CurveEntry.model_validate(payload)


def classify_limit_pair_name(name: str, kind: str) -> tuple[str, str, bool]:
    """Extract (clean_base_name, effective_detector, has_explicit_name_tag) for QP/AVG pairing."""
    clean = name.strip()
    if kind == "QP+AVG":
        return clean, "QP+AVG", False
    if _RE_SUFFIX_QP.search(clean):
        base = _RE_SUFFIX_QP.sub("", clean).strip(" -_(（.")
        if base:
            return re.sub(r"\s+", " ", base), "QP", True
    if _RE_SUFFIX_AVG.search(clean):
        base = _RE_SUFFIX_AVG.sub("", clean).strip(" -_(（.")
        if base:
            return re.sub(r"\s+", " ", base), "AVG", True
    if _RE_SUFFIX_PK.search(clean):
        return clean, "PK", True
    m = _RE_INFIX_DET.search(clean)
    if m:
        det = "QP" if m.group(1).upper().startswith("Q") else "AVG"
        pre = clean[: m.start()].rstrip(" -_(（")
        post = clean[m.end() :].lstrip(" -_)）.")
        base = re.sub(r"\s+", " ", (pre + (" " if pre and post else "") + post).strip())
        if base:
            return base, det, True
    return re.sub(r"\s+", " ", clean).rstrip("."), kind, False


def _norm_pair_key(base: str) -> str:
    # Collapse whitespace/hyphen spacing quirks (e.g. 'IEC 61000-6-3' vs 'IEC61000-6-3', 'DC- CE' vs 'DC-CE')
    return re.sub(r"[\s_\-]+", "", base).lower()


def merge_paired_limits(entries: list[CurveEntry]) -> tuple[list[CurveEntry], dict[str, str]]:
    """Merge paired same-name QP and AVG limit entries into single QP+AVG entries.

    Also deduplicates exact-identical (same base name + detector + points) entries
    and returns id_remap mapping absorbed IDs to surviving IDs.
    """
    if len(entries) < 2:
        return list(entries), {}

    id_remap: dict[str, str] = {}
    # Step 1: deduplicate identical entries (same normalized base, detector, interpolation, points)
    deduped: list[CurveEntry] = []
    seen_sig: dict[tuple, str] = {}
    for entry in entries:
        base, det, _ = classify_limit_pair_name(entry.name, entry.kind)
        sig = (
            _norm_pair_key(base),
            det,
            entry.interpolation,
            tuple(entry.points),
            tuple(entry.avgPoints) if entry.avgPoints else None,
        )
        if sig in seen_sig:
            id_remap[entry.id] = seen_sig[sig]
            continue
        seen_sig[sig] = entry.id
        deduped.append(entry)

    # Step 2: pair matching QP and AVG entries into unified QP+AVG entries
    groups: dict[tuple[str, str], list[tuple[int, str, str, bool, CurveEntry]]] = {}
    for idx, entry in enumerate(deduped):
        if entry.kind == "QP+AVG" or entry.avgPoints is not None:
            continue
        base, det, explicit = classify_limit_pair_name(entry.name, entry.kind)
        if det not in ("QP", "AVG"):
            continue
        key = (_norm_pair_key(base), entry.interpolation)
        groups.setdefault(key, []).append((idx, base, det, explicit, entry))

    merged_by_qp_idx: dict[int, CurveEntry] = {}
    absorbed_indices: set[int] = set()

    for grp in groups.values():
        qps = [item for item in grp if item[2] == "QP"]
        avgs = [item for item in grp if item[2] == "AVG"]
        if not qps or not avgs:
            continue
        # Prefer explicit-tagged pair when extra bare/duplicate variants exist.
        exp_qps = [item for item in qps if item[3]]
        exp_avgs = [item for item in avgs if item[3]]
        pair_qp = None
        pair_avg = None
        if len(qps) == 1 and len(avgs) == 1:
            pair_qp, pair_avg = qps[0], avgs[0]
        elif len(exp_qps) == 1 and len(exp_avgs) == 1:
            pair_qp, pair_avg = exp_qps[0], exp_avgs[0]
        if pair_qp is None or pair_avg is None:
            continue

        qp_idx, base_name, _, _, qp_entry = pair_qp
        avg_idx, _, _, _, avg_entry = pair_avg
        merged = qp_entry.model_copy(update={
            "name": base_name,
            "kind": "QP+AVG",
            "avgPoints": list(avg_entry.points),
            "updatedAt": max(qp_entry.updatedAt or "", avg_entry.updatedAt or ""),
        })
        merged_by_qp_idx[qp_idx] = merged
        absorbed_indices.add(avg_idx)
        id_remap[avg_entry.id] = merged.id
        # Resolve transitive remaps from step 1
        for k, v in list(id_remap.items()):
            if v == avg_entry.id:
                id_remap[k] = merged.id

    result: list[CurveEntry] = []
    for idx, entry in enumerate(deduped):
        if idx in absorbed_indices:
            continue
        result.append(merged_by_qp_idx.get(idx, entry))
    return result, id_remap


def load_curve_folder(folder: Path, *, is_limit: bool) -> list[CurveEntry]:
    """Load all valid .lmt or .fct files from `folder` sorted by filename."""
    ext = LIMIT_EXT if is_limit else FACTOR_EXT
    if not folder.is_dir():
        return []
    entries: list[CurveEntry] = []
    seen_ids: set[str] = set()
    for path in sorted(folder.iterdir(), key=lambda p: p.name.casefold()):
        if not path.is_file() or path.suffix.lower() != ext:
            continue
        try:
            text = path.read_text(encoding="utf-8-sig")
            entry = parse_curve_text(text, is_limit=is_limit, fallback_name=path.stem)
        except Exception:
            continue
        if entry.id in seen_ids:
            continue
        seen_ids.add(entry.id)
        entries.append(entry)
    return entries


def sync_curve_folder(folder: Path, entries: list[CurveEntry], *, is_limit: bool) -> list[Path]:
    """Atomically sync `entries` to individual .lmt / .fct files in `folder`."""
    ext = LIMIT_EXT if is_limit else FACTOR_EXT
    folder.mkdir(parents=True, exist_ok=True)

    # Map existing files by their parsed id so renames/deletes stay clean
    existing_by_id: dict[str, Path] = {}
    for path in folder.iterdir():
        if not path.is_file() or path.suffix.lower() != ext:
            continue
        try:
            parsed = parse_curve_text(path.read_text(encoding="utf-8-sig"), is_limit=is_limit, fallback_name=path.stem)
            existing_by_id[parsed.id] = path
        except Exception:
            continue

    used_names: set[str] = set()
    written: list[Path] = []
    keep_paths: set[Path] = set()

    for entry in entries:
        stem = _safe_stem(entry.name, entry.id)
        candidate = stem
        suffix = 2
        while candidate.casefold() in used_names:
            candidate = f"{stem}_{suffix}"
            suffix += 1
        used_names.add(candidate.casefold())

        target = folder / f"{candidate}{ext}"
        content = serialize_curve(entry, is_limit=is_limit)
        tmp = folder / f".{candidate}{ext}.tmp"
        tmp.write_text(content, encoding="utf-8")
        os.replace(tmp, target)
        written.append(target)
        keep_paths.add(target.resolve())

    # Remove stale files whose curve id was deleted or renamed
    for old_path in existing_by_id.values():
        if old_path.resolve() not in keep_paths:
            try:
                old_path.unlink(missing_ok=True)
            except OSError:
                pass
    return written
