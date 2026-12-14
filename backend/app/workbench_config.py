"""Local configuration for the standalone simulation workbench."""
from __future__ import annotations

import re

from typing import Annotated, Literal

from pydantic import BaseModel, Field, FiniteFloat, model_validator

Name = Annotated[str, Field(min_length=1, max_length=120)]
Point = tuple[Annotated[FiniteFloat, Field(gt=0)], FiniteFloat]


LisnControl = Literal["auto", "manual", "8129RC", "ENV216", "ENV4200", "ENV432", "ESH2Z5", "ESH3Z5"]
LISN_MODELS = ("8129RC", "ENV216", "ENV4200", "ENV432", "ESH2Z5", "ESH3Z5")


def normalize_phase(label: str) -> str:
    name = label.strip().upper()
    if name in ("ALL", "全部", "全部测试线", "全线通用"):
        return "all"
    if name in ("L 相", "L相"):
        return "L"
    if name in ("N 相", "N相"):
        return "N"
    return name


def resolve_lisn_model(name: str, control: LisnControl) -> str:
    if control != "auto":
        return control
    key = re.sub(r"[^A-Z0-9]", "", name.upper())
    if "ENV216" in key or "EV216" in key:
        return "ENV216"
    if "8129" in key:
        return "8129RC"
    return next((model for model in LISN_MODELS[2:] if model in key), "manual")


class CurveEntry(BaseModel):
    id: Name
    name: Name
    kind: Literal["QP+AVG", "QP", "AVG", "PK", "LISN", "线缆", "限幅器", "放大器", "滤波器", "其他"]
    interpolation: Literal["LOG", "LIN"] = "LOG"
    phase: Annotated[str, Field(max_length=40)] = ""
    points: list[tuple[Annotated[FiniteFloat, Field(ge=0)], FiniteFloat]] = Field(max_length=5000)
    avgPoints: list[tuple[Annotated[FiniteFloat, Field(ge=0)], FiniteFloat]] | None = Field(default=None, max_length=5000)
    category: str = ""
    source: str = ""
    updatedAt: str = ""
    linePoints: dict[str, list[Point]] | None = Field(default=None, max_length=64)
    lisnControl: LisnControl = "auto"
    lisnAuto: bool = False

    @model_validator(mode="after")
    def validate_curves(self):
        if self.linePoints is None:
            is_limit = self.kind in ("QP+AVG", "PK", "QP", "AVG")
            minimum = 2 if is_limit else 1
            if not is_limit and any(freq == 0 for freq, _ in self.points):
                raise ValueError("因子频率须大于零")
            if self.lisnAuto or len(self.points) < minimum:
                raise ValueError("缺少有效频点或 LISN 相线曲线")
            if self.avgPoints is not None:
                if not is_limit:
                    raise ValueError("仅限值曲线支持 avgPoints")
                if len(self.avgPoints) < 2:
                    raise ValueError("AVG 限值至少需要两个有效频点")
                self.kind = "QP+AVG"
            elif self.kind == "QP+AVG":
                raise ValueError("QP+AVG 限值需同时提供 QP 与 AVG 曲线折点")
            return self
        if self.kind != "LISN" or not self.linePoints:
            raise ValueError("LISN 至少需要一条有效相线曲线")
        lines = {}
        for raw, points in self.linePoints.items():
            line = normalize_phase(raw)
            if not line or len(line) > 40 or line in lines or not 0 < len(points) <= 5000:
                raise ValueError("LISN 相线重复、名称无效或缺少有效频点")
            normalized = sorted((round(freq, 4), round(db, 3)) for freq, db in points)
            if normalized[0][0] <= 0 or len({freq for freq, _ in normalized}) != len(normalized):
                raise ValueError("LISN 频率须大于零且不能重复")
            lines[line] = normalized
        model = resolve_lisn_model(self.name, self.lisnControl)
        if self.lisnAuto and model == "manual":
            raise ValueError("开启自动控制时，请选择接收机远控型号")
        if model != "manual":
            allowed = {"L", "L1", "N", "all"}
            if model not in ("ENV216", "ESH3Z5"):
                allowed.update(("L2", "L3"))
            if set(lines) - allowed or {"L", "L1"} <= set(lines):
                raise ValueError(f"LISN {model} 的相线与远控端口不匹配")
        self.linePoints = lines
        return self


Positive = Annotated[FiniteFloat, Field(gt=0)]


class StandardScript(BaseModel):
    standardId: Name
    standardName: Name
    limitA: Name
    limitB: Name
    startMhz: Positive
    stopMhz: Positive
    phaseSystem: Literal["single", "three"]


class MacroEntry(BaseModel):
    id: Name
    name: Name
    lines: Annotated[str, Field(max_length=120)]
    strategy: Literal["auto_seg", "margin", "maximum"]
    margin: FiniteFloat
    ranges: list[Point] = Field(max_length=100)
    qp: bool
    avg: bool
    readOnly: bool
    autoSave: bool = False
    standardScript: StandardScript | None = None
    quickAuto: bool = False
    finalAvgMode: Literal["smart", "all", "none"] = "smart"

    @model_validator(mode="after")
    def validate_standard_script(self):
        if self.quickAuto and (self.standardScript or self.readOnly or not self.autoSave or not self.avg):
            raise ValueError("主页全自动须预扫 PK 和 AVG 并逐相保存")
        script = self.standardScript
        if script is None:
            return self
        if script.standardId != script.limitA:
            raise ValueError("标准脚本的 QP 限值与标准标识不一致")
        lines = [line.strip() for line in self.lines.split(",")]
        allowed = {"L", "N"} if script.phaseSystem == "single" else {"L1", "L2", "L3", "N"}
        if len(set(lines)) != len(lines) or not set(lines) <= allowed:
            raise ValueError("请选择与供电系统匹配且不重复的测试相线")
        self.lines = ",".join(lines)
        if not (self.autoSave and self.qp and self.avg) or self.readOnly or self.strategy != "auto_seg":
            raise ValueError("标准脚本须逐相预扫、分段标点、终测并自动保存")
        if not self.ranges:
            return self
        if len(self.ranges) != 6 or self.ranges[0][0] != script.startMhz or self.ranges[-1][1] != script.stopMhz:
            raise ValueError("标准脚本的六段标点区间须覆盖整个测试频段")
        for index, (low, high) in enumerate(self.ranges):
            if high <= low or (index and self.ranges[index - 1][1] != low):
                raise ValueError("标准脚本的标点区间须连续且递增")
        return self


TabText = Annotated[str, Field(min_length=1, max_length=40, pattern=r"^[^\r\n]+$")]


class ScanRange(BaseModel):
    index: int = Field(ge=1, le=10)
    enabled: bool
    startMhz: Positive | None
    stopMhz: Positive | None
    rbwKhz: Positive
    dwellMs: Positive
    stepKhz: Positive
    att: TabText
    preamp: bool
    rfInput: TabText

    @model_validator(mode="after")
    def validate_band(self):
        if self.enabled and (self.startMhz is None or self.stopMhz is None):
            raise ValueError("启用的扫描段必须填写起止频率")
        if self.startMhz is not None and self.stopMhz is not None and self.stopMhz <= self.startMhz:
            raise ValueError("扫描段终止频率须大于起始频率")
        return self


class ScanTable(BaseModel):
    id: Name
    name: Name
    startMhz: Positive
    stopMhz: Positive
    scanMode: Literal["LOG", "LIN"]
    measTimeS: Positive
    disTop: FiniteFloat
    disBot: FiniteFloat
    rfInput: TabText
    coupling: TabText
    traDet: TabText
    trbDet: TabText
    preselector: bool
    preamp: bool
    ranges: list[ScanRange] = Field(max_length=10)
    legacy: bool = False

    @model_validator(mode="after")
    def validate_table(self):
        if self.stopMhz <= self.startMhz or self.disTop <= self.disBot:
            raise ValueError("扫描表起止频率或显示范围有误")
        if len({row.index for row in self.ranges}) != len(self.ranges):
            raise ValueError("扫描段编号重复")
        if not any(row.enabled for row in self.ranges):
            raise ValueError("请至少启用一段扫描")
        return self


class ScanConfig(BaseModel):
    start: Annotated[FiniteFloat, Field(gt=0)] = 0.15
    stop: Annotated[FiniteFloat, Field(gt=0)] = 30
    rbw: Annotated[FiniteFloat, Field(gt=0)] = 9
    attenuation: Annotated[str, Field(max_length=24)] = "auto"
    limitA: Name = "cispr32_b"
    limitB: Name = "cispr32_b"
    scanKind: Literal["spectrum", "receiver"] = "receiver"
    scanTableId: str = Field(default="", max_length=120)
    vbw: Positive = 30
    sweepTime: Positive = 3
    holdTime: Positive = 45
    dwell: Positive = 10
    step: Positive = 4.5
    detectors: Literal["PK + AVG", "PK + QP + AVG", "PK", "AVG", "QP"] = "PK + AVG"
    measurementMode: Literal["Conduction", "Clamp", "Loop", "ISN"] = "Conduction"
    referenceLevel: FiniteFloat = 80
    displayRange: Positive = 80
    scale: Literal["LOG", "LIN"] = "LOG"
    warningDb: Annotated[FiniteFloat, Field(ge=0)] = 6
    hideLimitNames: bool = False
    hideLimits: bool = False


class ConfigureEntry(ScanConfig):
    id: Name
    name: Name


class SpectrumProfileParams(BaseModel):
    start: Annotated[FiniteFloat, Field(gt=0)] = 0.15
    stop: Annotated[FiniteFloat, Field(gt=0)] = 30
    rbw: Annotated[FiniteFloat, Field(gt=0)] = 9
    vbw: Positive = 30
    sweepTime: Positive = 3
    holdTime: Positive = 45
    attenuation: Annotated[str, Field(max_length=24)] = "Auto"
    detectors: Literal["PK + AVG", "PK + QP + AVG", "PK", "AVG", "QP"] = "PK + AVG"


class ConfigureDisplayConfig(BaseModel):
    measurementMode: Literal["Conduction", "Clamp", "Loop", "ISN"] = "Conduction"
    referenceLevel: FiniteFloat = 80
    displayRange: Positive = 80
    scale: Literal["LOG", "LIN"] = "LOG"
    warningDb: Annotated[FiniteFloat, Field(ge=0)] = 6
    hideLimitNames: bool = False
    hideLimits: bool = False


class ConfigureProfile(BaseModel):
    id: Name
    name: Name
    kind: Literal["spectrum", "receiver"]
    updatedAt: Annotated[str, Field(max_length=64)] = ""
    display: ConfigureDisplayConfig = Field(default_factory=ConfigureDisplayConfig)
    limitAName: Annotated[str, Field(max_length=120)] = ""
    limitBName: Annotated[str, Field(max_length=120)] = ""
    factors: dict[Annotated[str, Field(max_length=64)], Annotated[str, Field(max_length=120)]] = Field(
        default_factory=dict, max_length=69
    )
    spectrum: SpectrumProfileParams | None = None
    scanTable: ScanTable | None = None


class ReceiverConfig(BaseModel):
    model: Literal["ESR", "ESU", "ESCI", "ESW"] = "ESR"
    transport: Literal["auto", "visa", "visa32", "ni48832", "serial", "tcp"] = "auto"
    address: int = Field(default=20, ge=0, le=30)
    resource: Annotated[str, Field(max_length=100)] = "GPIB0"
    serial: Annotated[str, Field(max_length=100)] = ""
    host: Annotated[str, Field(max_length=253)] = ""
    port: int = Field(default=5025, ge=1, le=65535)


class ReportHeader(BaseModel):
    company: Annotated[str, Field(max_length=120)] = ""
    site: Annotated[str, Field(max_length=120)] = ""
    tel: Annotated[str, Field(max_length=120)] = ""
    engineer: Annotated[str, Field(max_length=120)] = ""
    address: Annotated[str, Field(max_length=250)] = ""


class BatchFinalPrefs(BaseModel):
    pkMode: Literal["qp_avg", "qp"] = "qp_avg"
    peakMode: Literal["narrow", "off"] = "narrow"
    settleMode: Literal["smart", "fixed", "cispr15"] = "smart"
    mtS: Positive = 1.0
    maxWaitS: Positive = 6.0
    peakHoldS: Positive = 5.0
    spanKhz: FiniteFloat | None = Field(default=None, gt=0, le=500_000)


class UiPreferences(BaseModel):
    visibility: dict[Literal["pk", "avg", "qp", "limitA", "limitB"], bool] = Field(
        default_factory=lambda: {"pk": True, "avg": True, "qp": True, "limitA": True, "limitB": True}
    )
    limitLineStyle: Literal["solid", "dashed", "mixed"] = "solid"
    activeDetector: Literal["PK", "AVG", "QP"] = "PK"
    autoMarkTarget: Literal["pk_avg", "pk", "avg"] = "pk_avg"
    finalDetectors: Literal["qp", "avg", "qp_avg"] = "qp_avg"
    bottomTab: Literal["marks", "eut"] = "marks"
    bottomHeight: int = Field(default=224, ge=120, le=560)
    bottomCollapsed: bool = False
    selectedPhase: Annotated[str, Field(max_length=24)] = ""
    autoLines: Annotated[str, Field(max_length=24)] = "all"
    autoFinal: bool = True
    autoFinalMode: Literal["smart", "all", "none"] = "smart"
    autoConnectReceiver: bool = False
    lastArchiveId: Annotated[str, Field(max_length=120)] = ""
    lastRecordId: Annotated[str, Field(max_length=120)] = ""
    activeSpeProfileId: Annotated[str, Field(max_length=120)] = ""
    activeRecProfileId: Annotated[str, Field(max_length=120)] = ""
    favoriteLimits: list[Annotated[str, Field(max_length=120)]] = Field(default_factory=list, max_length=200)
    batchFinal: BatchFinalPrefs = Field(default_factory=BatchFinalPrefs)
    eutDefaults: dict[
        Literal["operator", "site", "temp", "humidity", "airPress"],
        Annotated[str, Field(max_length=120)],
    ] = Field(default_factory=dict)


class WorkbenchConfig(BaseModel):
    limits: list[CurveEntry] = Field(default_factory=list, max_length=5000)
    factors: list[CurveEntry] = Field(default_factory=list, max_length=5000)
    slots: dict[str, str] = Field(default_factory=dict, max_length=69)
    macros: list[MacroEntry] = Field(default_factory=list, max_length=100)
    templates: list[ConfigureEntry] = Field(default_factory=list, max_length=100)
    configureProfiles: list[ConfigureProfile] = Field(default_factory=list, max_length=200)
    scanTables: list[ScanTable] = Field(default_factory=list, max_length=200)
    scan: ScanConfig = Field(default_factory=ScanConfig)
    receiver: ReceiverConfig = Field(default_factory=ReceiverConfig)
    report: ReportHeader = Field(default_factory=ReportHeader)
    chartColors: dict[
        Literal["limitA", "limitB", "pk", "avg", "qp", "grid", "reference"],
        Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")],
    ] = Field(default_factory=dict)
    ui: UiPreferences = Field(default_factory=UiPreferences)

    def remap_limit_ids(self, ids: dict[str, str]):
        if not ids:
            return
        for entry in [self.scan, *self.templates]:
            entry.limitA = ids.get(entry.limitA, entry.limitA)
            entry.limitB = ids.get(entry.limitB, entry.limitB)
        for macro in self.macros:
            script = macro.standardScript
            if script is not None:
                script.standardId = ids.get(script.standardId, script.standardId)
                script.limitA = ids.get(script.limitA, script.limitA)
                script.limitB = ids.get(script.limitB, script.limitB)
