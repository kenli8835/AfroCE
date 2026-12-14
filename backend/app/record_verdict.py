"""Measurement evidence used by the archive, revisions and reports."""
import math

LABELS = {"partial": "未测完", "prescan": "PRE-SCAN", "pass": "PASS", "fail": "FAIL"}


def number(value):
    if value is None or isinstance(value, bool):
        return None
    try:
        value = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return value if math.isfinite(value) else None


def point_result(mark):
    actual, limit = number(mark.get("actual")), number(mark.get("limit"))
    if actual is None or limit is None or mark.get("overload"):
        return None
    return actual <= limit


def final_qp(mark):
    return (mark.get("det") == "QP" and not mark.get("overload") and
            (mark.get("finalQp") is True or
             (number(mark.get("targetFreq")) is not None and
              (str(mark.get("id", "")).startswith("fn-") or bool(mark.get("sourceDetector"))))))


def evaluate(doc, pk, avg):
    """Return record result, acquisition completeness and PK/AVG coverage."""
    state = doc.get("scanState")
    count = len(pk)
    total = number(doc.get("totalPoints"))
    partial = (doc.get("verdict") == "partial" or state in ("stopped", "running", "failed") or
               (total is not None and count < total))
    complete = False if partial else True if state == "completed" and count and total == count else None
    channels = bool(count and len(avg) == count and all(v is not None and math.isfinite(v) for v in pk)
                    and all(v is not None and math.isfinite(v) for v in avg))
    marks = doc.get("marks") or []
    results = [point_result(m) for m in marks]
    qps = [m for m in marks if final_qp(m)]
    averages = [m for m in marks if m.get("det") in ("AVG", "CAV")]
    targets = [number(m.get("targetFreq", m.get("f"))) for m in qps]
    candidates = [number(m.get("targetFreq", m.get("f"))) for m in marks if m.get("det") == "PK"]
    covered = all(f is not None and any(t is not None and abs(t-f) < .0001 for t in targets) for f in candidates)
    if doc.get("archivePlaceholder"):
        result = ""
    elif partial:
        result = "partial"
    elif any(point_result(m) is False for m in qps + averages):
        result = "fail"
    elif (complete and channels and qps and averages and covered and None not in results
          and all(r is True for m, r in zip(marks, results) if m.get("det") != "PK")
          and doc.get("mergedEvidenceComplete", not doc.get("mergedFrom"))):
        result = "pass"
    else:
        result = "prescan"
    return result, complete, channels

