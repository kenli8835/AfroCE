from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Protocol

TOTAL_POINTS = 20_000
MIN_FREQ_HZ = 150_000.0
MAX_FREQ_HZ = 30_000_000.0
MID_KNOT_FREQ_HZ = 500_000.0
MID_KNOT_INDEX = 4_545
STEP_FREQ_HZ = 5_000_000.0
STEP_FREQ_INDEX = 13_236

_SPURS: tuple[tuple[float, float, float, float, float], ...] = (
    (185_000.0, 14_000.0, 26.5, 0.88, 0.72),
    (320_000.0, 22_000.0, 23.0, 0.87, 0.69),
    (492_000.0, 24_000.0, 25.2, 0.90, 0.75),
    (780_000.0, 38_000.0, 21.8, 0.85, 0.64),
    (1_350_000.0, 52_000.0, 27.6, 0.91, 0.78),
    (2_450_000.0, 85_000.0, 22.4, 0.86, 0.66),
    (3_820_000.0, 110_000.0, 19.5, 0.84, 0.62),
    (5_000_000.0, 95_000.0, 27.8, 0.92, 0.79),
    (7_600_000.0, 190_000.0, 24.5, 0.88, 0.71),
    (13_560_000.0, 260_000.0, 29.4, 0.93, 0.82),
    (21_400_000.0, 420_000.0, 21.0, 0.84, 0.60),
    (27_120_000.0, 520_000.0, 23.5, 0.87, 0.67),
)


@dataclass(frozen=True)
class RawBatchSlice:
    start_index: int
    count: int
    freq_hz: list[float]
    pk: list[float]
    avg: list[float]
    qp: list[float]


class PrescanDataSource(Protocol):
    """预扫数据来源抽象接口，便于后续替换为真实接收机 SCPI 分块读取。"""

    @property
    def source_id(self) -> str: ...

    @property
    def total_points(self) -> int: ...

    def read_slice(self, start_index: int, count: int) -> RawBatchSlice: ...


def _js_round(value: float) -> int:
    return math.floor(value + 0.5)


def _round_db(value: float) -> float:
    return math.floor(value * 100.0 + 0.5) / 100.0


def _mulberry32(seed: int):
    state = seed & 0xFFFFFFFF

    def next_float() -> float:
        nonlocal state
        state = (state + 0x6D2B79F5) & 0xFFFFFFFF
        t = ((state ^ (state >> 15)) * (1 | state)) & 0xFFFFFFFF
        t = (t + ((t ^ (t >> 7)) * (61 | t) & 0xFFFFFFFF)) ^ t
        t &= 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    return next_float


def _fill_log_freq_segment(
    freq_hz: list[float],
    start_idx: int,
    end_idx: int,
    start_hz: float,
    end_hz: float,
) -> None:
    span_count = end_idx - start_idx
    log0 = math.log(start_hz)
    log1 = math.log(end_hz)
    for i in range(start_idx, end_idx + 1):
        if i == start_idx:
            freq_hz[i] = float(start_hz)
        elif i == end_idx:
            freq_hz[i] = float(end_hz)
        else:
            t = (i - start_idx) / span_count
            raw = float(_js_round(math.exp(log0 + (log1 - log0) * t)))
            prev = freq_hz[i - 1]
            freq_hz[i] = max(prev + 1.0, raw)


@dataclass(frozen=True)
class _GeneratedSweep:
    freq_hz: list[float]
    pk: list[float]
    avg: list[float]
    qp: list[float]


_DATASET_CACHE: dict[int, _GeneratedSweep] = {}


def _generate_sweep(seed: int) -> _GeneratedSweep:
    cached = _DATASET_CACHE.get(seed)
    if cached is not None:
        return cached

    freq_hz = [0.0] * TOTAL_POINTS
    pk = [0.0] * TOTAL_POINTS
    avg = [0.0] * TOTAL_POINTS
    qp = [0.0] * TOTAL_POINTS

    _fill_log_freq_segment(freq_hz, 0, MID_KNOT_INDEX, MIN_FREQ_HZ, MID_KNOT_FREQ_HZ)
    _fill_log_freq_segment(freq_hz, MID_KNOT_INDEX, STEP_FREQ_INDEX, MID_KNOT_FREQ_HZ, STEP_FREQ_HZ)
    _fill_log_freq_segment(freq_hz, STEP_FREQ_INDEX, TOTAL_POINTS - 1, STEP_FREQ_HZ, MAX_FREQ_HZ)

    rand = _mulberry32(seed)
    log_span = math.log10(MAX_FREQ_HZ / MIN_FREQ_HZ)

    for i in range(TOTAL_POINTS):
        f = freq_hz[i]
        f_mhz = f / 1_000_000.0
        log_pos = math.log10(f / MIN_FREQ_HZ) / log_span

        floor_val = 31.5 - 5.2 * log_pos + 2.4 * math.sin(log_pos * math.pi * 3.1)
        harmonic_phase = abs(math.sin((math.pi * f) / 68_000.0))
        harmonic_bump = math.pow(1.0 - harmonic_phase, 6.0) * (7.5 * (1.0 - 0.55 * log_pos))

        spur_pk = 0.0
        spur_qp = 0.0
        spur_avg = 0.0
        for center_hz, width_hz, pk_gain, qp_ratio, avg_ratio in _SPURS:
            norm = (f - center_hz) / width_hz
            if abs(norm) <= 4.5:
                g = math.exp(-0.5 * norm * norm) * pk_gain
                if g > spur_pk:
                    spur_pk = g
                    spur_qp = g * qp_ratio
                    spur_avg = g * avg_ratio

        n1 = (rand() - 0.5) * 3.8
        n2 = (rand() - 0.5) * 1.9
        ripple = 1.1 * math.cos(f_mhz * 2.7 + i * 0.015)

        pk_val = _round_db(floor_val + harmonic_bump + spur_pk + n1 + ripple + 3.2)
        qp_gap = 1.4 + rand() * 2.1
        raw_qp = floor_val + harmonic_bump * 0.78 + spur_qp + n2 + ripple * 0.8 + 1.1
        qp_val = _round_db(min(pk_val - 0.25, max(raw_qp, pk_val - qp_gap - 3.5)))

        avg_gap = 2.1 + rand() * 2.8
        raw_avg = floor_val - 4.4 + harmonic_bump * 0.45 + spur_avg + n2 * 0.65
        avg_val = _round_db(min(qp_val - 0.3, max(raw_avg, qp_val - avg_gap - 5.0)))

        pk[i] = pk_val
        qp[i] = qp_val
        avg[i] = avg_val

    sweep = _GeneratedSweep(freq_hz=freq_hz, pk=pk, avg=avg, qp=qp)
    if len(_DATASET_CACHE) >= 8:
        _DATASET_CACHE.pop(next(iter(_DATASET_CACHE)))
    _DATASET_CACHE[seed] = sweep
    return sweep


class SimulatedPrescanDataSource:
    """确定性模拟预扫数据源：150 kHz ~ 30 MHz，20,000 点，含 PK / AVG / QP 与精确 5 MHz 阶跃点。"""

    def __init__(self, seed: int = 20261124) -> None:
        self._seed = seed
        self._sweep = _generate_sweep(seed)

    @property
    def source_id(self) -> str:
        return f"sim-prescan-{self._seed}"

    @property
    def total_points(self) -> int:
        return TOTAL_POINTS

    def read_slice(self, start_index: int, count: int) -> RawBatchSlice:
        if start_index < 0 or start_index >= TOTAL_POINTS or count <= 0:
            return RawBatchSlice(
                start_index=max(0, start_index),
                count=0,
                freq_hz=[],
                pk=[],
                avg=[],
                qp=[],
            )
        end_index = min(TOTAL_POINTS, start_index + count)
        return RawBatchSlice(
            start_index=start_index,
            count=end_index - start_index,
            freq_hz=self._sweep.freq_hz[start_index:end_index],
            pk=self._sweep.pk[start_index:end_index],
            avg=self._sweep.avg[start_index:end_index],
            qp=self._sweep.qp[start_index:end_index],
        )
