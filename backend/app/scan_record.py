"""Shared real-receiver archive fields and calibrated waveform representation."""
from typing import Annotated

from pydantic import BaseModel, Field

from .archive_limits import PRESETS
from .factor_chain import configured_factor

ShortText = Annotated[str, Field(max_length=120)]


class ArchiveMetadata(BaseModel):
    customer: ShortText = ""
    product: ShortText = ""
    model: ShortText = ""
    line: ShortText = ""
    operator: ShortText = ""
    site: ShortText = ""
    formatName: ShortText = ""
    voltage: ShortText = ""
    temp: ShortText = ""
    humidity: ShortText = ""
    airPress: ShortText = ""
    note: Annotated[str, Field(max_length=4000)] = ""


def limit_curve(config, id_, slot):
    custom = next((item for item in config.limits if item.id == id_), None)
    if custom:
        points = (custom.avgPoints or custom.points) if slot == "B" else custom.points
        allowed = ("QP+AVG", "AVG") if slot == "B" else ("QP+AVG", "QP", "PK")
        if custom.kind not in allowed or len(points) < 2:
            raise ValueError(f"Limit {slot}：{custom.name} 与检波器不匹配或频点不足")
        return custom.name, custom.interpolation, sorted(points, key=lambda point: point[0])
    if id_ not in PRESETS:
        raise ValueError(f"未找到 Limit {slot}：{id_}")
    interp, a, b = PRESETS[id_]
    return "", interp, b if slot == "B" else a


def limit_changes(config, limits):
    changes = {}
    for slot, id_ in limits.items():
        name, interp, points = limit_curve(config, id_, slot)
        changes.update({("limitId" if slot == "A" else "limitBId"): id_, f"limit{slot}Name": name,
                        f"limit{slot}Points": points if name else [], f"limit{slot}Interp": interp})
    return changes


def scan_document(config, line, points, metadata):
    correction = configured_factor(config, line)
    trace = []
    for point in points:
        factor = correction(point["freqHz"])
        row = {"f": point["freqHz"] / 1e6, "factor": factor}
        for key in ("pk", "avg", "qp"):
            value = point.get(key)
            if value is not None:
                row["raw" + key.title()] = value
                row[key] = value + factor
        trace.append(row)
    by_id = {item.id: item for item in config.factors}
    used_factors = []
    for slot_key in ("LISN", "线缆", "限幅器", "放大器", "滤波器", "其他"):
        fid = config.slots.get(slot_key)
        if fid and fid in by_id:
            used_factors.append({"kind": slot_key, "id": fid, "name": by_id[fid].name})
    doc = dict(metadata, trace=trace, line=line, limitId=config.scan.limitA, limitBId=config.scan.limitB,
               activeSlots=config.slots, usedFactors=used_factors, scanParams=config.scan.model_dump())
    for slot, id_ in (("A", config.scan.limitA), ("B", config.scan.limitB)):
        custom = next((item for item in config.limits if item.id == id_), None)
        if custom:
            pts = custom.avgPoints if (slot == "B" and custom.avgPoints) else custom.points
            doc.update({f"limit{slot}Name": custom.name, f"limit{slot}Points": pts,
                        f"limit{slot}Interp": custom.interpolation})
    return doc
