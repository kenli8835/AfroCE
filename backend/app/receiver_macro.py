"""Acquire, mark and archive each physical phase of a receiver automation script."""
from bisect import bisect_left, bisect_right
import math
import re
from uuid import uuid4

from .archive_limits import PRESETS
from .esw import MAX_POINTS, MeasurementStopped, attenuation, make_scan_plan
from .factor_chain import configured_factor
from .gpib_receiver import LEGACY_MODELS, legacy_module, legacy_scan_mode
from .scan_record import scan_document
from .workbench_config import normalize_phase, resolve_lisn_model


def _phase(label):
    line = normalize_phase(label)
    return "L1" if line == "L" else line


def _control_model(config, line, required):
    phase = _phase(line)
    slots = config.slots
    factors = {item.id: item for item in config.factors if item.kind == "LISN"}
    primary = factors.get(slots.get("LISN"))
    alias = "L" if phase == "L1" else phase
    factor = primary if primary and primary.linePoints else next(
        (factors[slots[key]] for key in (f"LISN:{phase}", f"LISN:{alias}", "LISN:all")
         if slots.get(key) in factors), primary)
    model = resolve_lisn_model(factor.name, factor.lisnControl) if factor and factor.lisnAuto else "manual"
    if model == "manual":
        if required:
            raise ValueError("请在转换因子页装配支持自动切相的 LISN 并启用远控")
        return None
    if config.receiver.model not in (*LEGACY_MODELS, "ESW"):
        raise ValueError(f"{config.receiver.model} 尚不支持 LISN 自动切相")
    supported = ("L1", "N") if model in ("ENV216", "ESH3Z5") else ("L1", "L2", "L3", "N")
    tags = factor.linePoints if factor.linePoints else {normalize_phase(factor.phase) or "all": factor.points}
    if phase not in supported or not any(tags.get(key) for key in (phase, alias, "all")):
        raise ValueError(f"LISN {factor.name} 不能远控 {line} 或缺少该相线的因子曲线")
    return model


def _switch(rx, receiver_model, line, model, stop):
    phase = _phase(line)
    scpi = legacy_module("ce_scpi")
    if receiver_model in LEGACY_MODELS:
        scpi.switch_lisn_phase(rx, phase, lisn_model=model)
        return
    rx.select_receiver()
    aliases = scpi.LISN_MODELS[model]
    active = rx.query(":INP:LISN:TYPE?").strip().strip('"').upper().replace("-", "")
    active = {"FOURPHASE": "FOUR", "TWOPHASE": "TWO"}.get(active, active)
    if active not in aliases:
        rx.set_checked(":INP:LISN:TYPE", aliases[0])
    rx.io.write(":INP:LISN:PHAS " + phase)
    if rx.query("*OPC?") != "1":
        raise ValueError(f"LISN 未确认切换至 {phase}")
    rx.check("切换 LISN 相线")
    if stop.wait(.3):
        raise MeasurementStopped()
    actual = rx.query(":INP:LISN:PHAS?").strip().strip('"')
    rx.check("回读 LISN 相线")
    if scpi.normalize_lisn_phase(actual) != phase:
        raise ValueError(f"LISN 相线回读不一致：设定 {phase}，回读 {actual}")


def _curve(config, id_, avg):
    curve = next((item for item in config.limits if item.id == id_), None)
    if curve:
        points = (curve.avgPoints or curve.points) if avg else curve.points
        if curve.kind not in (("AVG", "QP+AVG") if avg else ("QP", "QP+AVG", "PK")):
            raise ValueError(f"所选限值 {curve.name} 与检波器不匹配")
        interp = curve.interpolation
    elif id_ in PRESETS:
        interp, a, b = PRESETS[id_]
        points = b if avg else a
    else:
        raise ValueError(f"找不到限值 {id_}，请重新选择标准")
    # Keep the order of multiple values at a vertical limit discontinuity.
    points = sorted(points, key=lambda p: p[0])
    if len(points) < 2 or points[0][0] == points[-1][0]:
        raise ValueError("限值缺少有效频段")
    freqs, vals = zip(*points)

    def value(freq):
        i = bisect_left(freqs, freq)
        if i < len(freqs) and freqs[i] == freq:
            return min(vals[i:bisect_right(freqs, freq)])
        if i == 0 or i == len(freqs):
            return vals[0] if i == 0 else vals[-1]
        low, high = freqs[i-1], freqs[i]
        ratio = (math.log(freq / max(1e-6, low)) / math.log(high / max(1e-6, low))
                 if interp == "LOG" else (freq-low) / (high-low))
        return vals[i-1] + (vals[i]-vals[i-1]) * ratio

    return value, (freqs[0], freqs[-1])


def _standard_config(config, script):
    scan = config.scan
    table = next((t for t in config.scanTables if t.id == scan.scanTableId), None)
    bands = sorted((r for r in table.ranges if r.enabled), key=lambda r: r.startMhz) if table else []
    fits = bool(bands and bands[0].startMhz == script.startMhz and bands[-1].stopMhz == script.stopMhz and
                all(0 < right.startMhz - left.stopMhz <= max(left.stepKhz, right.stepKhz) / 1000 + 1e-9
                    for left, right in zip(bands, bands[1:])))
    tables = config.scanTables
    if fits:
        tables = [t.model_copy(update={"traDet": "PK", "trbDet": "AVG"}) if t.id == table.id else t for t in tables]
    scan = scan.model_copy(update=dict(start=script.startMhz, stop=script.stopMhz, limitA=script.limitA,
                                        limitB=script.limitB, scanKind="receiver", detectors="PK + AVG",
                                        scanTableId=table.id if fits else ""))
    return config.model_copy(update={"scan": scan, "scanTables": tables})


def _verify_scan(plan, points):
    channels = [det.lower() for det, _ in plan[1]]
    offset = 0
    for band in plan[0]:
        start = offset
        while offset < len(points) and points[offset]["freqHz"] <= band.stop + 1e-5:
            point = points[offset]
            expected = min(band.start + (offset - start) * band.step, band.stop)
            if not math.isclose(point["freqHz"], expected, rel_tol=0, abs_tol=1e-4):
                raise ValueError("预扫回传频率与扫描表不符")
            for channel in channels:
                raw = point.get(channel)
                if raw is None or not math.isfinite(raw) or abs(raw) > 1000:
                    raise ValueError(f"预扫缺少有效的 {channel.upper()} 读数")
            offset += 1
        if not band.grid_count <= offset - start <= band.max_count:
            raise ValueError("接收机未返回完整频段的预扫数据")
    if offset != len(points):
        raise ValueError("预扫返回了超出所选标准频段的数据")


class ReceiverMacro:
    def __init__(self, config, order, library, lock):
        macro = order.macro
        script = macro.standardScript
        self.macro, self.config = macro, _standard_config(config, script) if script else config
        if macro.quickAuto:
            scan = self.config.scan.model_copy(update={"detectors": "PK + AVG"})
            tables = [table.model_copy(update={"traDet": "PK", "trbDet": "AVG"})
                      if table.id == scan.scanTableId else table for table in self.config.scanTables]
            self.config = self.config.model_copy(update={"scan": scan, "scanTables": tables})
        self.peak_auto = bool(script or macro.quickAuto)
        self.lines = [normalize_phase(s) for s in re.split(r"[,，;；→、]+", macro.lines or order.line) if s.strip()]
        if not self.lines or len(self.lines) > 16 or len({_phase(s) for s in self.lines}) != len(self.lines):
            raise ValueError("请输入有效且不重复的相线序列")
        if macro.readOnly and (len(self.lines) != 1 or config.receiver.model not in LEGACY_MODELS):
            raise ValueError("读取现有迹线仅支持 ESR / ESU / ESCI 单线模式")
        required = bool(script) or len(self.lines) > 1
        self.controls = [None if macro.readOnly else _control_model(config, line, required) for line in self.lines]
        self.plan = None if macro.readOnly else make_scan_plan(self.config)
        if self.plan and config.receiver.model in LEGACY_MODELS:
            legacy_scan_mode(self.plan[1])
        scan = self.config.scan
        self.curves = {}
        for det, id_, avg in (("PK", scan.limitA, False), ("AVG", scan.limitB, True)):
            if not script and det == "AVG" and not macro.avg:
                continue
            fn, bounds = _curve(self.config, id_, avg)
            if script and (bounds[0] > script.startMhz or bounds[1] < script.stopMhz):
                raise ValueError("脚本频段超出所选限值，请重新选择标准")
            self.curves[det] = fn
        self.curves["QP"] = self.curves["PK"]
        self.library, self.lock = library, lock
        self.eut = order.eut.model_dump(exclude={"line", "customer"})
        self.pending = []
        self.total = sum(b.max_count for b in self.plan[0]) if self.plan else 0
        self.job = dict(id=uuid4().hex, kind="macro", status="running", total=self.total,
                        points=[], error="", archiveId=order.archiveId, macroProgress=dict(
                            stage="preparing", line=self.lines[0], lineIndex=0, lineCount=len(self.lines),
                            saved=[], completedLines=[], pendingLines=[], markers=[], control="running",
                            finalCompleted=0, finalTotal=0))
        self.progress = self.job["macroProgress"]

    def _stage(self, stage, **updates):
        with self.lock:
            self.progress.update(stage=stage, **updates)

    def wait_if_paused(self, stop):
        while not stop.is_set():
            with self.lock:
                if self.progress["control"] == "running":
                    return
                if self.progress["control"] == "pausing":
                    self.progress["control"] = "paused"
            stop.wait(.05)
        raise MeasurementStopped()

    def save_pending(self):
        # Caller serializes manual retries. The stable per-line run id also protects
        # against a committed mirror write whose acknowledgement was interrupted.
        while self.pending:
            snapshot, doc = self.pending[0]
            record = self.library.save_scan(self.job["archiveId"], snapshot, doc)
            with self.lock:
                self.progress["saved"].append({"line": doc["line"], "id": record["id"], "seqNo": record["seqNo"], "status": snapshot["status"]})
                self.pending.pop(0)
                self.progress["pendingLines"].pop(0)

    def _marker(self, detector, idx, point, source=None):
        hz, raw = point["freqHz"], point[detector.lower()]
        correction = self.correction(hz)
        level = raw + correction
        target = source["freqHz"] if source else hz
        limit = self.curves[detector](hz / 1e6)
        return dict(id=(source["id"] if source else f"{detector}-{idx}"), rawIndex=idx, freqHz=hz,
                    targetFreqHz=target, detector=detector, readingDb=level, rawDb=raw, factorDb=correction,
                    limitDb=limit, marginDb=limit-level, passed=level <= limit,
                    remark=("预扫标点" if not source else "实机终测"))

    def _extract_local_peaks(self, detector):
        points = self.job["points"]
        markers = [self._marker(detector, i, p) if p.get(detector.lower()) is not None else None
                   for i, p in enumerate(points)]
        peaks = []
        i = 1
        while i < len(markers) - 1:
            first = i
            mark = markers[i]
            if mark is None:
                i += 1
                continue
            level = mark["readingDb"]
            while i + 1 < len(markers) and markers[i + 1] and markers[i + 1]["readingDb"] == level:
                i += 1
            left = markers[first - 1]
            right = markers[i + 1] if i + 1 < len(markers) else None
            if left and right and left["readingDb"] < level and right["readingDb"] < level:
                peaks.append(min(markers[first:i + 1], key=lambda p: p["marginDb"]))
            i += 1
        return peaks

    def _picks_auto_multi(self, detectors=("PK", "AVG"), max_freq_count=6):
        points = self.job["points"]
        if not points:
            return []
        active_dets = [d for d in detectors if d in self.curves]
        if not active_dets:
            return []
        by_index = {}
        for det in active_dets:
            for peak in self._extract_local_peaks(det):
                idx = peak["rawIndex"]
                if idx not in by_index or peak["marginDb"] < by_index[idx]["scoreMarginDb"]:
                    by_index[idx] = {
                        "rawIndex": idx,
                        "freqHz": peak["freqHz"],
                        "scoreMarginDb": peak["marginDb"],
                    }
        if not by_index:
            return []

        def is_spaced(freq_hz, chosen, log_gap, min_hz):
            log_f = math.log10(max(1.0, freq_hz))
            for other in chosen:
                if abs(freq_hz - other["freqHz"]) < min_hz:
                    return False
                if abs(log_f - math.log10(max(1.0, other["freqHz"]))) < log_gap:
                    return False
            return True

        f_min = points[0]["freqHz"]
        f_max = points[-1]["freqHz"]
        if f_min <= 200_000 and f_max >= 25_000_000:
            bands = [
                (150_000.0, 500_000.0),
                (500_000.0, 1_000_000.0),
                (1_000_000.0, 2_000_000.0),
                (2_000_000.0, 5_000_000.0),
                (5_000_000.0, 12_000_000.0),
                (12_000_000.0, 30_000_000.0),
            ]
        else:
            safe_min = max(1.0, f_min)
            safe_max = max(safe_min * 1.01, f_max)
            log_min, log_max = math.log10(safe_min), math.log10(safe_max)
            bands = [
                (
                    10 ** (log_min + (log_max - log_min) * i / 6),
                    safe_max * 1.0001 if i == 5 else 10 ** (log_min + (log_max - log_min) * (i + 1) / 6),
                )
                for i in range(6)
            ]

        sorted_cands = sorted(by_index.values(), key=lambda c: (c["scoreMarginDb"], c["freqHz"]))
        selected = []
        strict_log_gap, strict_min_hz = 0.10, 35_000.0
        relaxed_log_gap, relaxed_min_hz = 0.045, 18_000.0

        # 阶段 1：余量 < 6 dB 风险峰无条件优先入选
        for cand in sorted_cands:
            if cand["scoreMarginDb"] >= 6.0:
                break
            if is_spaced(cand["freqHz"], selected, strict_log_gap, strict_min_hz):
                selected.append(cand)
                if len(selected) == max_freq_count:
                    break

        # 阶段 2：按 6 个 CE 子频段均衡选取代表峰
        if len(selected) < max_freq_count:
            band_picks = []
            for b_idx, (low, high) in enumerate(bands):
                in_band = [
                    c for c in sorted_cands
                    if c["freqHz"] >= low and (c["freqHz"] <= high if b_idx == len(bands) - 1 else c["freqHz"] < high)
                ]
                if not in_band:
                    continue
                covered = any(
                    s["freqHz"] >= low and (s["freqHz"] <= high if b_idx == len(bands) - 1 else s["freqHz"] < high)
                    for s in selected
                )
                if covered:
                    continue
                pick = next((c for c in in_band if is_spaced(c["freqHz"], selected, strict_log_gap, strict_min_hz)), None)
                if pick:
                    band_picks.append(pick)
            for pick in sorted(band_picks, key=lambda c: (c["scoreMarginDb"], c["freqHz"])):
                if len(selected) >= max_freq_count:
                    break
                if is_spaced(pick["freqHz"], selected, strict_log_gap, strict_min_hz):
                    selected.append(pick)

        # 阶段 3：全局兜底补足（先严格对数间距，不足再适度放宽）
        for log_gap, min_hz in ((strict_log_gap, strict_min_hz), (relaxed_log_gap, relaxed_min_hz)):
            if len(selected) >= max_freq_count:
                break
            for cand in sorted_cands:
                if len(selected) >= max_freq_count:
                    break
                if is_spaced(cand["freqHz"], selected, log_gap, min_hz):
                    selected.append(cand)

        selected.sort(key=lambda c: c["freqHz"])
        result = []
        for freq in selected:
            idx = freq["rawIndex"]
            point = points[idx]
            for det in active_dets:
                if point.get(det.lower()) is not None:
                    result.append(self._marker(det, idx, point))
        return result

    def _picks(self, detector):
        macro = self.macro
        points = self.job["points"]
        if self.peak_auto:
            return self._picks_auto_multi((detector,), max_freq_count=6)
        ranges = macro.ranges or [(points[0]["freqHz"]/1e6, points[-1]["freqHz"]/1e6)]
        picks, seen = [], set()
        for band_i, (low, high) in enumerate(ranges):
            best = None
            for idx, p in enumerate(points):
                hz = p["freqHz"]
                if hz < low * 1e6 or hz > high * 1e6 or hz in seen or p.get(detector.lower()) is None:
                    continue
                if macro.standardScript and band_i < len(ranges)-1 and hz == high * 1e6:
                    continue
                candidate = self._marker(detector, idx, p)
                score = -candidate["readingDb"] if macro.strategy == "auto_seg" else candidate["marginDb"]
                if best is None or score < best[0]:
                    best = score, candidate
            if best and (macro.strategy != "margin" or best[1]["marginDb"] <= macro.margin):
                seen.add(best[1]["freqHz"])
                picks.append(best[1])
            elif macro.standardScript:
                raise ValueError(f"{low:g}–{high:g} MHz 区间缺少 {detector} 实测点，请核对扫描步进与迹线")
        return picks

    def _measure_final(self, rx, stop, candidates):
        macro, cfg = self.macro, self.config
        if macro.readOnly or (macro.quickAuto and not macro.qp) or not (macro.qp or macro.avg):
            return candidates
        selected = [p for p in candidates if p["detector"] == "PK"] if self.peak_auto else candidates
        avg_by_idx = {p["rawIndex"]: p for p in candidates if p["detector"] == "AVG"} if self.peak_auto else {}
        avg_mode = getattr(macro, "finalAvgMode", "smart") or "smart"
        threshold = float(macro.margin)
        if self.peak_auto:
            per_point_dets = []
            for p in selected:
                paired_avg = avg_by_idx.get(p["rawIndex"])
                need_avg = bool(paired_avg) and (
                    avg_mode == "all" or (avg_mode == "smart" and paired_avg["marginDb"] < threshold)
                )
                per_point_dets.append(["QP", "AVG"] if need_avg else ["QP"])
            mode = "qp_avg" if any("AVG" in d for d in per_point_dets) else "qp"
        else:
            base_dets = [det for det, on in (("QP", macro.qp), ("AVG", macro.avg)) if on]
            per_point_dets = [base_dets for _ in selected]
            mode = "_".join(d.lower() for d in base_dets)
        orders = [
            {"frequencyHz": p["freqHz"], "detectors": "_".join(d.lower() for d in p_dets)}
            for p, p_dets in zip(selected, per_point_dets)
        ]
        results = []
        table = self.plan[2]
        dwell = table.measTimeS if table and .001 <= table.measTimeS <= 100 else 1.0
        final_marks = []
        replaced_avg_indices = set()

        def remaining_avg():
            if not self.peak_auto:
                return []
            return [c for c in candidates if c["detector"] == "AVG" and c["rawIndex"] not in replaced_avg_indices]

        def publish(rows):
            for p in rows:
                index = len(results)
                if index >= len(selected):
                    raise ValueError("接收机终测结果数量多于所选频点")
                source = selected[index]
                p_dets = per_point_dets[index]
                if p.get("targetFreqHz") != source["freqHz"] or p.get("overload"):
                    raise ValueError("接收机终测返回的目标频点或过载状态异常")
                for det in p_dets:
                    if p.get(det.lower()) is None or not math.isfinite(p[det.lower()]):
                        raise ValueError(f"接收机未返回 {det} 的有效终测读数")
                    orig = avg_by_idx.get(source["rawIndex"], source) if (self.peak_auto and det == "AVG") else source
                    mark = self._marker(det, orig["rawIndex"], p, orig)
                    mark["id"] = orig["id"] + "-" + det
                    mark["sourceDetector"], mark["sourceRawDb"] = orig["detector"], orig["rawDb"]
                    final_marks.append(mark)
                    if self.peak_auto and det == "AVG":
                        replaced_avg_indices.add(orig["rawIndex"])
                results.append(p)
                with self.lock:
                    self.progress["markers"] = final_marks[:] + selected[index+1:] + remaining_avg()
                    self.progress["finalCompleted"] = len(results)
            if len(results) < len(selected):
                self.wait_if_paused(stop)

        def progress(info):
            with self.lock:
                self.job["finalProgress"] = info

        if not selected:
            if self.peak_auto:
                return candidates
            raise ValueError("没有符合所选策略的终测候选点")
        self._stage("final", finalCompleted=0, finalTotal=len(selected))
        self.wait_if_paused(stop)
        options = dict(point_orders=orders, on_progress=progress)
        if cfg.receiver.model in LEGACY_MODELS:
            options.update(preamp=bool(table and table.preamp), coupling=table.coupling if table else None)
        rx.final([p["freqHz"] for p in selected], mode, dwell, cfg.scan.rbw * 1e3,
                 attenuation(cfg.scan.attenuation), stop, publish, **options)
        if stop.is_set():
            raise MeasurementStopped()
        if len(results) != len(selected):
            raise ValueError("终测结果数量不足，当前相线未归档")
        combined = final_marks + remaining_avg()
        if self.peak_auto:
            combined.sort(key=lambda m: (m["freqHz"], 0 if m["detector"] != "AVG" else 1))
        return combined

    def _acquire_line(self, rx, stop, publish, i, line):
        cfg = self.config
        self.correction = configured_factor(cfg, line)
        if self.controls[i]:
            self._stage("switching")
            _switch(rx, cfg.receiver.model, line, self.controls[i], stop)
        if stop.is_set():
            raise MeasurementStopped()
        if self.macro.readOnly:
            self._stage("reading")
            rx.receiver.check_transducer()
            rows, _ = legacy_module("ce_scpi").capture_current_trace(rx, cfg.receiver.model, MAX_POINTS)
            publish([dict(freqHz=hz, **levels) for hz, levels in rows])
        else:
            self._stage("scanning")
            rx.scan(self.plan, stop, publish, ref_level=cfg.scan.referenceLevel, display_range=cfg.scan.displayRange)
        if stop.is_set():
            raise MeasurementStopped()
        if not self.job["points"]:
            raise ValueError("接收机没有返回预扫迹线")
        if self.plan:
            _verify_scan(self.plan, self.job["points"])
        self._stage("marking")
        self.wait_if_paused(stop)
        det = "AVG" if not self.peak_auto and self.macro.avg and not self.macro.qp else "PK"
        if self.peak_auto:
            selected = self._picks_auto_multi(("PK", "AVG"), max_freq_count=6)
        else:
            selected = self._picks(det)
        self._stage("marking", markers=selected)
        marks = self._measure_final(rx, stop, selected)
        if stop.is_set():
            raise MeasurementStopped()
        return marks

    def _queue_line(self, line, marks, state):
        cfg = self.config
        points = self.job["points"]
        doc = scan_document(cfg, line, points, self.eut)
        doc["marks"] = [dict(id=m["id"], f=m["freqHz"]/1e6, targetFreq=m["targetFreqHz"]/1e6,
                             det=m["detector"], actual=m["readingDb"], raw=m["rawDb"], factor=m["factorDb"],
                             limit=m["limitDb"], margin=m["marginDb"], **{"pass": m["passed"]},
                             checked=True, remark=m["remark"], sourceDetector=m.get("sourceDetector"),
                             sourceRawDb=m.get("sourceRawDb")) for m in marks]
        doc["macro"] = self.macro.model_dump()
        if self.plan and self.plan[2]:
            doc["scanTable"] = self.plan[2].model_dump()

        snapshot = dict(id=uuid4().hex, status=state, total=len(points) if state == "completed" else self.total,
                        identity=self.job["identity"], points=points)
        with self.lock:
            self.pending.append((snapshot, doc))
            self.progress["pendingLines"].append(line)
            if state == "completed":
                self.progress["completedLines"].append(line)
            self.progress["markers"] = marks
        if self.macro.autoSave:
            self._stage("saving")
            self.save_pending()

    def run(self, rx, stop, publish):
        for i, line in enumerate(self.lines):
            self.wait_if_paused(stop)
            with self.lock:
                self.job["points"] = []
                self.job.pop("finalProgress", None)
                self._stage("preparing", line=line, lineIndex=i, markers=[], finalCompleted=0, finalTotal=0)
            try:
                marks = self._acquire_line(rx, stop, publish, i, line)
            except Exception as exc:
                if self.job["points"]:
                    state = "stopped" if isinstance(exc, MeasurementStopped) else "failed"
                    try:
                        self._queue_line(line, self.progress["markers"], state)
                    except Exception as save_error:
                        raise ValueError(f"相线 {line} 已中断，保存失败，可重试：{save_error}") from exc
                raise
            self._queue_line(line, marks, "completed")
        self._stage("completed")
