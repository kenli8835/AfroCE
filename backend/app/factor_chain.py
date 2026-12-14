import math
from bisect import bisect_left

from .workbench_config import WorkbenchConfig, normalize_phase


def configured_factor(config: WorkbenchConfig, line: str):
    phase = normalize_phase(line) or "L"
    alias = {"L": "L1", "L1": "L"}.get(phase, phase)
    by_id = {item.id: item for item in config.factors}

    def slot(key):
        return by_id.get(config.slots.get(key))

    primary = slot("LISN")
    lisn = (primary if primary and primary.linePoints else None) or slot(f"LISN:{phase}") or (
        slot(f"LISN:{alias}") or slot("LISN:all") or primary
    )
    curves = []
    for item in [lisn, *(slot(kind) for kind in ("线缆", "限幅器", "放大器", "滤波器", "其他"))]:
        if item is None:
            continue
        if item.linePoints:
            points = item.linePoints.get(phase) or item.linePoints.get(alias) or item.linePoints.get("all")
        else:
            tag = normalize_phase(item.phase) or "all"
            points = item.points if tag in ("all", phase, alias) else None
        if points:
            frequencies, values = zip(*sorted(points, key=lambda point: point[0]))
            curves.append((frequencies, values, -1 if item.kind == "放大器" else 1))

    def correction(freq_hz):
        freq = freq_hz / 1e6
        total = 0.0
        for frequencies, values, sign in curves:
            upper = bisect_left(frequencies, freq)
            if upper == 0:
                value = values[0]
            elif upper == len(frequencies):
                value = values[-1]
            else:
                low, high = math.log(frequencies[upper - 1]), math.log(frequencies[upper])
                ratio = (math.log(freq) - low) / (high - low)
                value = values[upper - 1] + (values[upper] - values[upper - 1]) * ratio
            total += sign * value
        return math.floor(total * 100 + 0.5) / 100

    return correction
