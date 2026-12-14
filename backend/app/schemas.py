from __future__ import annotations

import math
from typing import Any, Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator

API_VERSION = "2.0"

TaskStatus = Literal["pending", "running", "paused", "completed", "stopped", "failed"]


class CreateTaskRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    batchSize: int = Field(default=400, ge=1, le=5000, description="每批推送采样点数")
    intervalMs: int = Field(default=35, ge=0, le=2000, description="批次间隔毫秒数")
    seed: int = Field(default=20261124, description="确定性模拟种子")
    failAtPoint: int | None = Field(
        default=None,
        ge=1,
        le=20000,
        description="可选故障注入：达到该点数后触发采集失败终态",
    )
    forceReplace: bool = Field(
        default=False,
        description="若已有运行/暂停中的任务，是否先停止旧任务再创建新任务",
    )


class TaskStatusResponse(BaseModel):
    apiVersion: str = API_VERSION
    serverInstanceId: str
    taskId: str
    status: TaskStatus
    totalPoints: int
    receivedCount: int
    batchSize: int
    intervalMs: int
    lastEventSeq: int
    sourceId: str
    errorCode: str | None = None
    errorMessage: str | None = None
    createdAt: str
    startedAt: str | None = None
    finishedAt: str | None = None


class BatchEventPayload(BaseModel):
    apiVersion: str = API_VERSION
    serverInstanceId: str
    taskId: str
    eventSeq: int
    startIndex: int
    count: int
    receivedCount: int
    totalPoints: int
    status: TaskStatus
    freqHz: list[float]
    pk: list[float]
    avg: list[float]
    qp: list[float]


class StatusEventPayload(BaseModel):
    apiVersion: str = API_VERSION
    serverInstanceId: str
    taskId: str
    eventSeq: int
    status: TaskStatus
    receivedCount: int
    totalPoints: int
    message: str = ""


class TerminalEventPayload(BaseModel):
    apiVersion: str = API_VERSION
    serverInstanceId: str
    taskId: str
    eventSeq: int
    status: Literal["completed", "stopped", "failed"]
    receivedCount: int
    totalPoints: int
    errorCode: str | None = None
    errorMessage: str | None = None


class PointsSliceResponse(BaseModel):
    apiVersion: str = API_VERSION
    serverInstanceId: str
    taskId: str
    status: TaskStatus
    startIndex: int
    count: int
    receivedCount: int
    totalPoints: int
    lastEventSeq: int
    freqHz: list[float]
    pk: list[float]
    avg: list[float]
    qp: list[float]


class HealthResponse(BaseModel):
    apiVersion: str = API_VERSION
    status: Literal["ok"] = "ok"
    serverInstanceId: str
    activeTaskId: str | None = None
    totalTasksInMemory: int
    simulationEnabled: bool = False


class ErrorResponse(BaseModel):
    apiVersion: str = API_VERSION
    serverInstanceId: str
    errorCode: str
    detail: str


class ParsedArchiveMarker(BaseModel):
    overload: bool = False
    validReading: bool = True
    readingAvailable: bool = True
    limitAvailable: bool = True
    finalQp: bool = False
    model_config = ConfigDict(populate_by_name=True)

    id: str
    rawIndex: int
    freqHz: float
    targetFreqHz: float | None = None
    detector: Literal["PK", "AVG", "QP"]
    readingDb: float
    limitDb: float
    limitSlot: Literal["A", "B"]
    marginDb: float
    pass_: bool = Field(alias="pass", serialization_alias="pass")
    rawDb: float | None = None
    factorDb: float | None = None
    remark: str = ""
    checked: bool | None = None


class ParsedArchiveRecord(BaseModel):
    scanComplete: bool | None = None
    channelsComplete: bool = False
    mergedEvidenceComplete: bool = True
    archivePlaceholder: bool = False
    libraryId: str | None = None
    recordIndex: int
    seqNo: int
    line: str = ""
    customer: str = ""
    product: str = ""
    model: str = ""
    testDate: str = ""
    temp: str = ""
    humidity: str = ""
    airPress: str = ""
    operator: str = ""
    site: str = ""
    voltage: str = ""
    formatName: str = ""
    note: str = ""
    verdict: str = ""
    limitId: str = ""
    limitBId: str = ""
    limitAName: str = ""
    limitBName: str = ""
    limitAPoints: list[list[float]] = Field(default_factory=list)
    limitAInterp: str = "LOG"
    limitBPoints: list[list[float]] = Field(default_factory=list)
    limitBInterp: str = "LOG"
    traceFormat: str
    pointCount: int
    hasPk: bool
    hasAvg: bool
    hasQp: bool
    freqHz: list[float]
    pk: list[float | None]
    avg: list[float | None]
    qp: list[float | None]
    factorDb: list[float | None] = Field(default_factory=list)
    activeSlots: dict[str, str] = Field(default_factory=dict)
    usedFactors: list[dict[str, str]] = Field(default_factory=list)
    marks: list[ParsedArchiveMarker]


class ParsedArchiveResponse(BaseModel):
    apiVersion: str = API_VERSION
    readOnly: bool = True
    fileName: str = ""
    archiveFormat: str
    customer: str = ""
    testDate: str = ""
    recordCount: int
    nextSeqNo: int | None = None
    archiveId: str | None = None
    records: list[ParsedArchiveRecord]


FinalDetectorMode = Literal["qp_avg", "qp", "avg"]
FinalPointStatus = Literal["pending", "measuring", "completed", "failed", "cancelled"]
FinalTaskStatus = Literal["running", "completed", "partial_failed", "cancelled", "failed"]


class FinalPointInput(BaseModel):
    markerId: str = Field(min_length=1, max_length=64)
    rawIndex: int = -1
    freqHz: float = Field(gt=0)
    prescanDetector: Literal["PK", "AVG", "QP"] = "PK"
    prescanReadingDb: float
    prescanLimitDb: float | None = None
    prescanMarginDb: float | None = None
    prescanPass: bool | None = None
    prescanPickMode: str = "nearest"

    @field_validator("freqHz", "prescanReadingDb")
    @classmethod
    def _must_be_finite(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("数值必须为有限浮点数")
        return value


class PrescanSnapshotInput(BaseModel):
    """发起终测时冻结的预扫快照输入（离线传 traceB64，服务模式由服务端按 prescanTaskId 抽取）。"""

    pointCount: int = Field(ge=0, le=200_000)
    totalPoints: int = Field(ge=1, le=200_000)
    prescanStatus: str = "idle"
    limitSpec: dict[str, Any] = Field(default_factory=dict)
    markers: list[dict[str, Any]] = Field(default_factory=list)
    traceB64: str | None = None
    factorLine: str | None = Field(default=None, max_length=40)


class PrescanWaveformMeta(BaseModel):
    pointCount: int
    totalPoints: int
    prescanStatus: str
    prescanComplete: bool
    hasPk: bool
    hasAvg: bool
    hasQp: bool
    storedBytes: int


class CreateFinalTaskRequest(BaseModel):
    sourceMode: Literal["offline", "service", "archive"]
    prescanTaskId: str | None = None
    detectors: FinalDetectorMode = "qp_avg"
    limitAName: str = "限值 A (QP/PK)"
    limitBName: str = "限值 B (AVG)"
    points: list[FinalPointInput] = Field(min_length=1, max_length=200)
    failIndices: list[int] = Field(default_factory=list)
    stepDelayMs: int = Field(default=60, ge=0, le=2000)
    prescanSnapshot: PrescanSnapshotInput | None = None
    retestLimitSpec: dict | None = None


class FinalPointResult(BaseModel):
    markerId: str
    rawIndex: int
    freqHz: float
    isSimulated: bool = True
    prescanDetector: Literal["PK", "AVG", "QP"]
    prescanReadingDb: float
    prescanLimitDb: float | None = None
    prescanMarginDb: float | None = None
    prescanPass: bool | None = None
    prescanPickMode: str = "nearest"
    status: FinalPointStatus
    qpDb: float | None = None
    qpLimitDb: float | None = None
    qpMarginDb: float | None = None
    qpPass: bool | None = None
    avgDb: float | None = None
    avgLimitDb: float | None = None
    avgMarginDb: float | None = None
    avgPass: bool | None = None
    error: str | None = None
    measuredAt: float | None = None


class FinalTaskSnapshot(BaseModel):
    apiVersion: str = API_VERSION
    taskId: str
    isSimulated: bool = True
    modeLabel: str = "模拟终测"
    sourceMode: Literal["offline", "service"]
    prescanTaskId: str | None = None
    detectors: FinalDetectorMode
    status: FinalTaskStatus
    totalPoints: int
    completedPoints: int
    failedPoints: int
    limitAName: str
    limitBName: str
    results: list[FinalPointResult]
    createdAt: float
    finishedAt: float | None = None


class EutEnvironment(BaseModel):
    formatName: str = Field(default="", max_length=120)
    voltage: str = Field(default="", max_length=120)
    operator: str = Field(default="", max_length=120)
    site: str = Field(default="", max_length=120)
    temp: str = Field(default="", max_length=120)
    humidity: str = Field(default="", max_length=120)
    airPress: str = Field(default="", max_length=120)


class SaveSimRecordRequest(BaseModel):
    """客户端保存请求。

    只有 idempotencyKey、finalTaskId 与 EUT 元数据会被采用；sourceMode、prescanTaskId、
    detectors、finalStatus、限值与读数一律以服务端终测任务快照为准（客户端值可能已过期
    或被篡改，仅作为旧客户端的兼容字段接收后丢弃）。
    """

    idempotencyKey: str = Field(min_length=1, max_length=128)
    finalTaskId: str = Field(min_length=1, max_length=64)
    eutCustomer: str = Field(default="", max_length=60)
    eutProduct: str = ""
    eutModel: str = ""
    eutLine: str = "L1"
    eutEnvironment: EutEnvironment = Field(default_factory=EutEnvironment)
    eutNote: str = ""
    # 以下字段服务端不采信，保留仅为兼容既有客户端请求体。
    sourceMode: Literal["offline", "service", "archive"] | None = None
    prescanTaskId: str | None = None
    detectors: FinalDetectorMode | None = None
    finalStatus: FinalTaskStatus | None = None
    limitAName: str = ""
    limitBName: str = ""
    points: list[FinalPointResult] = Field(default_factory=list)


class StoredWaveformWrite(BaseModel):
    """服务端冻结并准备原子落库的波形数据。"""

    encoding: str = "f64le_b64_v1"
    pointCount: int
    totalPoints: int
    prescanStatus: str
    prescanComplete: bool
    hasPk: bool
    hasAvg: bool
    hasQp: bool
    limitSpecJson: str
    markersJson: str
    traceBlob: bytes
    storedBytes: int


class SimRecordWrite(BaseModel):
    """服务端权威写入内容：终测任务快照 + 操作员填写的 EUT 元数据 + 可选预扫波形快照。"""

    idempotencyKey: str
    finalTaskId: str
    sourceMode: Literal["offline", "service"]
    prescanTaskId: str | None = None
    detectors: FinalDetectorMode
    finalStatus: FinalTaskStatus
    eutCustomer: str = ""
    eutProduct: str = ""
    eutModel: str = ""
    eutLine: str = "L1"
    eutEnvironment: EutEnvironment = Field(default_factory=EutEnvironment)
    eutNote: str = ""
    limitAName: str = ""
    limitBName: str = ""
    points: list[FinalPointResult]
    waveform: StoredWaveformWrite | None = None


class SavedSimRecordSummary(BaseModel):
    recordId: str
    idempotencyKey: str
    isSimulated: bool = True
    modeLabel: str = "模拟"
    sourceMode: Literal["offline", "service"]
    prescanTaskId: str | None = None
    finalTaskId: str
    detectors: FinalDetectorMode
    finalStatus: FinalTaskStatus
    eutCustomer: str = ""
    eutProduct: str
    eutModel: str
    eutLine: str
    limitAName: str
    limitBName: str
    totalPoints: int
    completedPoints: int
    failedPoints: int
    createdAt: str
    hasWaveform: bool = False
    waveformMeta: PrescanWaveformMeta | None = None


class SavedSimRecordDetail(SavedSimRecordSummary):
    eutEnvironment: EutEnvironment = Field(default_factory=EutEnvironment)
    eutNote: str
    points: list[FinalPointResult]


class SimRecordWaveformResponse(BaseModel):
    apiVersion: str = API_VERSION
    recordId: str
    isSimulated: bool = True
    modeLabel: str = "模拟测试"
    sourceMode: Literal["offline", "service"]
    prescanTaskId: str | None = None
    finalTaskId: str
    pointCount: int
    totalPoints: int
    prescanStatus: str
    prescanComplete: bool
    hasPk: bool
    hasAvg: bool
    hasQp: bool
    storedBytes: int
    encoding: str = "f64le_b64_v1"
    traceB64: str
    limitSpec: dict[str, Any]
    markers: list[dict[str, Any]]


class SaveSimRecordResponse(BaseModel):
    apiVersion: str = API_VERSION
    isSimulated: bool = True
    duplicate: bool
    record: SavedSimRecordDetail
    classifiedPath: str = ""


class SimRecordListResponse(BaseModel):
    apiVersion: str = API_VERSION
    records: list[SavedSimRecordSummary]
    # 分页与筛选元数据：records 只承载当前页，total 是整个模拟库的命中条数。
    total: int = 0
    page: int = 1
    pageSize: int = 50


ReportVerdict = Literal[
    "pass",
    "fail",
    "not_selected",
    "not_measured",
    "failed",
    "cancelled",
    "unknown",
]


class ReportDetectorCell(BaseModel):
    """报告单元格：一个检波器在一个测点上的读数/限值/余量/判定。"""

    selected: bool
    readingDb: float | None = None
    limitDb: float | None = None
    marginDb: float | None = None
    passed: bool | None = None
    verdict: ReportVerdict
    verdictLabel: str


class ReportPointRow(BaseModel):
    order: int
    markerId: str
    freqHz: float
    freqLabel: str
    prescan: ReportDetectorCell
    qp: ReportDetectorCell
    avg: ReportDetectorCell
    status: FinalPointStatus
    statusLabel: str
    reason: str = ""
    lines: int = 1


class ReportIssue(BaseModel):
    order: int
    freqLabel: str
    kind: str
    kindLabel: str
    reason: str


class ReportPage(BaseModel):
    pageNo: int
    pageType: Literal["points", "waveform", "points_with_waveform"] = "points"
    firstOrder: int | None = None
    lastOrder: int | None = None
    rowCount: int = 0


ReportWaveformStatus = Literal["available", "missing", "corrupted"]


class ReportWaveformInfo(BaseModel):
    status: ReportWaveformStatus = "missing"
    notice: str = ""
    pointCount: int = 0
    totalPoints: int = 0
    prescanStatus: str = ""
    prescanComplete: bool = False
    hasPk: bool = False
    hasAvg: bool = False
    hasQp: bool = False
    chartUrl: str | None = None


class ReportPagination(BaseModel):
    pageCount: int = 1
    rowsPerFullPage: int = 0
    pages: list[ReportPage] = Field(default_factory=list)


class ReportEut(BaseModel):
    product: str = ""
    model: str = ""
    line: str = ""
    note: str = ""


class ReportDocument(BaseModel):
    """已保存模拟记录的报告快照：预览与 PDF 共用同一份结构。"""

    apiVersion: str = API_VERSION
    recordId: str
    title: str
    watermark: str
    isSimulated: bool = True
    modeLabel: str
    sourceMode: Literal["offline", "service"]
    sourceLabel: str
    prescanTaskId: str | None = None
    finalTaskId: str
    detectors: FinalDetectorMode
    detectorsLabel: str
    finalStatus: FinalTaskStatus
    finalStatusLabel: str
    createdAt: str
    eut: ReportEut
    limitAName: str = ""
    limitBName: str = ""
    totalPoints: int
    completedPoints: int
    failedPoints: int
    cancelledPoints: int
    notMeasuredPoints: int
    complete: bool
    incompleteTitle: str = ""
    incompleteSummary: str = ""
    issues: list[ReportIssue] = Field(default_factory=list)
    rows: list[ReportPointRow] = Field(default_factory=list)
    pagination: ReportPagination = Field(default_factory=ReportPagination)
    waveform: ReportWaveformInfo = Field(default_factory=ReportWaveformInfo)
    generatedAt: str = ""
