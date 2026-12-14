from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import re

from .workbench_config import ConfigureProfile

CONFIGURE_PROFILE_FORMAT = "afroce-configure-profile"
CONFIGURE_PROFILE_SCHEMA_VERSION = 1


def _safe_stem(name: str, fallback: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", str(name or "").strip()).strip(" .")
    cleaned = re.sub(r"\.(?:spe|rec)\.afroce\.json$", "", cleaned, flags=re.I)
    cleaned = re.sub(r"\.json$", "", cleaned, flags=re.I).strip(" .")
    if not cleaned or re.fullmatch(r"(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?", cleaned, re.I):
        cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", fallback).strip(" .") or "profile"
    return cleaned[:96]


def _profile_to_file_payload(profile: ConfigureProfile) -> dict:
    payload: dict = {
        "format": CONFIGURE_PROFILE_FORMAT,
        "schemaVersion": CONFIGURE_PROFILE_SCHEMA_VERSION,
        "id": profile.id,
        "kind": profile.kind,
        "name": profile.name,
        "updatedAt": profile.updatedAt or datetime.now(timezone.utc).isoformat(),
        "display": profile.display.model_dump(),
        "limits": {
            "limitAName": profile.limitAName,
            "limitBName": profile.limitBName,
        },
        "factors": dict(profile.factors),
    }
    if profile.kind == "spectrum" and profile.spectrum is not None:
        payload["spectrum"] = profile.spectrum.model_dump()
    if profile.kind == "receiver" and profile.scanTable is not None:
        payload["scanTable"] = profile.scanTable.model_dump()
    return payload


def _parse_profile_file(path: Path, expected_kind: str) -> ConfigureProfile | None:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict):
        return None
    if raw.get("format") not in (None, CONFIGURE_PROFILE_FORMAT):
        return None
    kind = raw.get("kind") or expected_kind
    if kind != expected_kind:
        return None

    limits_obj = raw.get("limits") if isinstance(raw.get("limits"), dict) else {}
    limit_a_name = str(limits_obj.get("limitAName", raw.get("limitAName", "")) or "").strip()
    limit_b_name = str(limits_obj.get("limitBName", raw.get("limitBName", "")) or "").strip()
    stem = re.sub(r"\.(?:spe|rec)\.afroce$", "", path.stem, flags=re.I)
    name = str(raw.get("name") or stem).strip() or stem
    profile_id = str(raw.get("id") or f"cfg_{expected_kind}_{_safe_stem(name, stem)}").strip()

    normalized = {
        "id": profile_id,
        "name": name,
        "kind": expected_kind,
        "updatedAt": str(raw.get("updatedAt") or raw.get("exportedAt") or ""),
        "display": raw.get("display") if isinstance(raw.get("display"), dict) else {},
        "limitAName": limit_a_name,
        "limitBName": limit_b_name,
        "factors": raw.get("factors") if isinstance(raw.get("factors"), dict) else {},
        "spectrum": raw.get("spectrum") if expected_kind == "spectrum" else None,
        "scanTable": raw.get("scanTable") if expected_kind == "receiver" else None,
    }
    try:
        return ConfigureProfile.model_validate(normalized)
    except ValueError:
        return None


def load_configure_folder(root: Path) -> list[ConfigureProfile]:
    """Load SPE/REC configure profiles from `<root>/spe/` and `<root>/rec/`."""
    spe_dir = root / "spe"
    rec_dir = root / "rec"
    spe_dir.mkdir(parents=True, exist_ok=True)
    rec_dir.mkdir(parents=True, exist_ok=True)

    loaded: list[ConfigureProfile] = []
    seen_ids: set[str] = set()
    for folder, kind in ((spe_dir, "spectrum"), (rec_dir, "receiver")):
        for file_path in sorted(folder.glob("*.json"), key=lambda p: p.name.lower()):
            profile = _parse_profile_file(file_path, kind)
            if profile is None:
                continue
            if profile.id in seen_ids:
                profile = profile.model_copy(update={"id": f"{profile.id}_{len(seen_ids)}"})
            seen_ids.add(profile.id)
            loaded.append(profile)
    return loaded


def sync_configure_folder(root: Path, profiles: list[ConfigureProfile]) -> None:
    """Sync SPE/REC configure profiles into `<root>/spe/` and `<root>/rec/`."""
    spe_dir = root / "spe"
    rec_dir = root / "rec"
    spe_dir.mkdir(parents=True, exist_ok=True)
    rec_dir.mkdir(parents=True, exist_ok=True)

    expected_by_dir: dict[Path, set[str]] = {spe_dir: set(), rec_dir: set()}
    for profile in profiles:
        is_spe = profile.kind == "spectrum"
        target_dir = spe_dir if is_spe else rec_dir
        suffix = ".spe.afroce.json" if is_spe else ".rec.afroce.json"
        stem = _safe_stem(profile.name, profile.id)
        file_name = f"{stem}{suffix}"
        if file_name.lower() in expected_by_dir[target_dir]:
            file_name = f"{stem}_{_safe_stem(profile.id, '2')}{suffix}"
        expected_by_dir[target_dir].add(file_name.lower())

        target_path = target_dir / file_name
        content = json.dumps(_profile_to_file_payload(profile), ensure_ascii=False, indent=2) + "\n"
        if not target_path.exists() or target_path.read_text(encoding="utf-8") != content:
            target_path.write_text(content, encoding="utf-8")

    for target_dir, suffix_glob in ((spe_dir, "*.spe.afroce.json"), (rec_dir, "*.rec.afroce.json")):
        keep = expected_by_dir[target_dir]
        for existing in target_dir.glob(suffix_glob):
            if existing.name.lower() not in keep:
                try:
                    existing.unlink()
                except OSError:
                    pass
