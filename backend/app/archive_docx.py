# -*- coding: utf-8 -*-
"""CE 传导发射 A4 报告：原生 OOXML（.docx）导出。

与 assets/ce_report.js 的 HTML/PDF 版式保持 1:1 一致：
- A4 纵向、10mm 四边距
- 顶部公司页眉（Logo + 公司名/地址/电话 + Site/File/Page）
- 6 行元信息表（Note 独占末行整行）
- 频谱图外框 + 嵌入 PNG
- 10 列离散 Mark / 终测数据表（表头跨页重复）
- 虚线顶边框页脚（图例说明 + Engineer Signature）
"""
from __future__ import annotations

import base64
import io
from .record_verdict import LABELS, point_result
import os
import struct
import zipfile

EMU_PT = 12700
W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
WP_NS = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
PIC_NS = "http://schemas.openxmlformats.org/drawingml/2006/picture"
PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"

CONTENT_WIDTH = 10772  # 11906 - 2 * 567 twips (A4 减去左右各 10mm)


def _x(s) -> str:
    return (
        str(s if s is not None else "")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def _emu(pt: float) -> int:
    return max(1, int(round(float(pt) * EMU_PT)))


def _half(pt: float) -> int:
    return max(2, int(round(float(pt) * 2)))


def _png_size(data: bytes) -> tuple[int, int]:
    if len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
        w, h = struct.unpack(">II", data[16:24])
        if w > 0 and h > 0:
            return w, h
    return 1440, 620


def _decode_plot_png(plot_url: str) -> bytes | None:
    s = str(plot_url or "")
    idx = s.find("base64,")
    if idx < 0:
        return None
    try:
        return base64.b64decode(s[idx + 7:], validate=False)
    except Exception:
        return None


def _rpr(sz_pt: float = 8.5, bold: bool = False, color: str = "0F172A", underline: bool = False) -> str:
    parts = [
        '<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="微软雅黑" w:cs="Arial"/>',
        '<w:sz w:val="%d"/><w:szCs w:val="%d"/>' % (_half(sz_pt), _half(sz_pt)),
        '<w:color w:val="%s"/>' % color,
    ]
    if bold:
        parts.append("<w:b/><w:bCs/>")
    if underline:
        parts.append('<w:u w:val="single"/>')
    return "<w:rPr>" + "".join(parts) + "</w:rPr>"


def _runs(text: str, sz_pt: float = 8.5, bold: bool = False, color: str = "0F172A", underline: bool = False) -> str:
    rpr = _rpr(sz_pt=sz_pt, bold=bold, color=color, underline=underline)
    lines = str(text if text is not None else "").replace("\r\n", "\n").split("\n")
    out = []
    for i, ln in enumerate(lines):
        if i > 0:
            out.append("<w:r>%s<w:br/></w:r>" % rpr)
        out.append('<w:r>%s<w:t xml:space="preserve">%s</w:t></w:r>' % (rpr, _x(ln)))
    return "".join(out)


def _para(
    inner: str,
    align: str = "left",
    before_pt: float = 0,
    after_pt: float = 0,
    line_pt: float | None = None,
) -> str:
    sp = '<w:spacing w:before="%d" w:after="%d"' % (int(round(before_pt * 20)), int(round(after_pt * 20)))
    if line_pt is not None:
        sp += ' w:line="%d" w:lineRule="exact"' % int(round(line_pt * 20))
    sp += "/>"
    jc = '<w:jc w:val="%s"/>' % align if align != "left" else ""
    return "<w:p><w:pPr>%s%s</w:pPr>%s</w:p>" % (sp, jc, inner)


def _drawing(rid: str, doc_pr_id: int, w_pt: float, h_pt: float, name: str) -> str:
    cx, cy = _emu(w_pt), _emu(h_pt)
    return (
        "<w:r><w:drawing>"
        '<wp:inline distT="0" distB="0" distL="0" distR="0">'
        '<wp:extent cx="%d" cy="%d"/>'
        '<wp:effectExtent l="0" t="0" r="0" b="0"/>'
        '<wp:docPr id="%d" name="%s"/>'
        "<wp:cNvGraphicFramePr>"
        '<a:graphicFrameLocks xmlns:a="%s" noChangeAspect="1"/>'
        "</wp:cNvGraphicFramePr>"
        '<a:graphic xmlns:a="%s">'
        '<a:graphicData uri="%s">'
        '<pic:pic xmlns:pic="%s">'
        "<pic:nvPicPr>"
        '<pic:cNvPr id="0" name="%s"/>'
        "<pic:cNvPicPr/>"
        "</pic:nvPicPr>"
        "<pic:blipFill>"
        '<a:blip r:embed="%s"/>'
        "<a:stretch><a:fillRect/></a:stretch>"
        "</pic:blipFill>"
        "<pic:spPr>"
        '<a:xfrm><a:off x="0" y="0"/><a:ext cx="%d" cy="%d"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
        "</pic:spPr>"
        "</pic:pic>"
        "</a:graphicData>"
        "</a:graphic>"
        "</wp:inline>"
        "</w:drawing></w:r>"
    ) % (cx, cy, doc_pr_id, _x(name), A_NS, A_NS, PIC_NS, PIC_NS, _x(name), _x(rid), cx, cy)


def _borders(top=None, bottom=None, left=None, right=None, inside_h=None, inside_v=None) -> str:
    def _b(tag: str, spec) -> str:
        if spec is None:
            return '<w:%s w:val="none" w:sz="0" w:space="0" w:color="auto"/>' % tag
        val, sz, color = spec
        return '<w:%s w:val="%s" w:sz="%d" w:space="0" w:color="%s"/>' % (tag, val, sz, color)

    return (
        "<w:tblBorders>"
        + _b("top", top)
        + _b("left", left)
        + _b("bottom", bottom)
        + _b("right", right)
        + _b("insideH", inside_h)
        + _b("insideV", inside_v)
        + "</w:tblBorders>"
    )


def _tc(
    content: str,
    w_tw: int,
    fill: str | None = None,
    valign: str = "center",
    span: int = 1,
    pad_tb: int = 50,
    pad_lr: int = 90,
) -> str:
    tc_pr = ['<w:tcW w:w="%d" w:type="dxa"/>' % w_tw]
    if span > 1:
        tc_pr.append('<w:gridSpan w:val="%d"/>' % span)
    if fill:
        tc_pr.append('<w:shd w:val="clear" w:color="auto" w:fill="%s"/>' % fill)
    tc_pr.append('<w:vAlign w:val="%s"/>' % valign)
    tc_pr.append(
        '<w:tcMar><w:top w:w="%d" w:type="dxa"/><w:bottom w:w="%d" w:type="dxa"/>'
        '<w:left w:w="%d" w:type="dxa"/><w:right w:w="%d" w:type="dxa"/></w:tcMar>'
        % (pad_tb, pad_tb, pad_lr, pad_lr)
    )
    return "<w:tc><w:tcPr>%s</w:tcPr>%s</w:tc>" % ("".join(tc_pr), content)


def _tbl(cols: list[int], rows: list[str], borders_xml: str) -> str:
    grid = "".join('<w:gridCol w:w="%d"/>' % c for c in cols)
    tbl_pr = (
        "<w:tblPr>"
        '<w:tblW w:w="%d" w:type="dxa"/>'
        '<w:tblLayout w:type="fixed"/>'
        "%s"
        "</w:tblPr>" % (sum(cols), borders_xml)
    )
    return "<w:tbl>%s<w:tblGrid>%s</w:tblGrid>%s</w:tbl>" % (tbl_pr, grid, "".join(rows))


def render_ce_docx(
    records: list[dict],
    meta: dict | None = None,
    plots: list[str] | None = None,
    logo_path: str = "",
) -> bytes:
    """将 CE 测试记录列表渲染为与 A4 PDF 版式一致的原生 .docx 字节流。"""
    meta = meta or {}
    plots = plots or []
    records = list(records or [])
    if not records:
        raise ValueError("缺少要导出的测试记录")

    media_files: list[tuple[str, bytes, str]] = []
    rels: list[tuple[str, str]] = []
    next_rid = 1
    next_docpr = 1

    def _add_image(data: bytes, fname: str) -> str:
        nonlocal next_rid
        rid = "rId%d" % next_rid
        next_rid += 1
        media_files.append((fname, data, rid))
        rels.append((rid, "media/" + fname))
        return rid

    logo_rid = ""
    if logo_path and os.path.isfile(logo_path):
        try:
            with open(logo_path, "rb") as f:
                logo_bytes = f.read()
            if logo_bytes:
                logo_rid = _add_image(logo_bytes, "logo.png")
        except OSError:
            logo_rid = ""

    body_parts: list[str] = []
    total = len(records)

    for idx, doc in enumerate(records):
        if idx > 0:
            body_parts.append('<w:p><w:r><w:br w:type="page"/></w:r></w:p>')

        doc = doc or {}
        marks = doc.get("marks") or []
        verdict_lower = str(doc.get("verdict") or "").strip().lower()
        res_text = LABELS.get(verdict_lower, "—")
        res_color = {"pass": "0C6B47", "fail": "B91C1C"}.get(verdict_lower, "334155")
        seq_txt = "#%03d" % int(doc.get("seqNo") or 1)
        thp_parts = [doc.get("tempHum") or ""]
        if doc.get("airPressure"):
            ap = str(doc.get("airPressure")).strip()
            thp_parts.append(ap if ap.lower().endswith(("mbar", "hpa", "kpa", "pa")) else f"{ap} mbar")
        thp = " · ".join(p for p in thp_parts if p) or "—"
        created = str(doc.get("createdAt") or "")
        dt_str = " ".join(p for p in (doc.get("testDate") or "", created[11:] if len(created) > 11 else "") if p) or "—"

        # 1) 页眉 3 列表格
        if logo_rid:
            logo_cell_p = _para(_drawing(logo_rid, next_docpr, 32, 32, "logo.png"), align="center")
            next_docpr += 1
        else:
            logo_cell_p = _para("")

        co_name = str(meta.get("company") or "").strip() or "AfroCE EMC Lab"
        co_addr = str(meta.get("address") or "").strip()
        co_web = str(meta.get("website") or "").strip()
        co_tel = str(meta.get("tel") or "").strip()
        co_contact = "   ".join(p for p in (co_web, ("Tel: " + co_tel) if co_tel else "") if p)
        co_paras = [_para(_runs(co_name, sz_pt=10.0, bold=True, color="0F172A"), after_pt=1.5)]
        if co_addr:
            co_paras.append(_para(_runs(co_addr, sz_pt=8.0, color="334155"), after_pt=1))
        if co_contact:
            co_paras.append(_para(_runs(co_contact, sz_pt=8.0, color="334155")))

        site_txt = "Site: %s" % (doc.get("site") or meta.get("site") or "EMC 1#")
        page_txt = "File: %s · Page %d/%d" % (seq_txt, idx + 1, total)
        pg_paras = [
            _para(_runs(site_txt, sz_pt=8.0, color="475569"), align="right", after_pt=1.5),
            _para(_runs(page_txt, sz_pt=8.0, color="475569"), align="right"),
        ]

        hdr_row = "<w:tr>%s%s%s</w:tr>" % (
            _tc(logo_cell_p, 820, pad_tb=20, pad_lr=40),
            _tc("".join(co_paras), 7452, pad_tb=20, pad_lr=60),
            _tc("".join(pg_paras), 2500, pad_tb=20, pad_lr=40),
        )
        body_parts.append(_tbl([820, 7452, 2500], [hdr_row], _borders(bottom=("single", 12, "0F172A"))))

        # 2) 标题
        body_parts.append(
            _para(
                _runs("Conducted Emission Measurement Report", sz_pt=12.0, bold=True, color="0F172A"),
                align="center",
                before_pt=5,
                after_pt=5,
            )
        )

        # 3) 6 行元信息表
        meta_cols = [1720, 3666, 1720, 3666]
        grid_bdr = _borders(
            top=("single", 4, "CBD5E1"),
            bottom=("single", 4, "CBD5E1"),
            left=("single", 4, "CBD5E1"),
            right=("single", 4, "CBD5E1"),
            inside_h=("single", 4, "CBD5E1"),
            inside_v=("single", 4, "CBD5E1"),
        )

        def _kv_row(k1: str, v1: str, k2: str, v2: str, v2_bold: bool = False, v2_color: str = "111111") -> str:
            return "<w:tr>%s%s%s%s</w:tr>" % (
                _tc(_para(_runs(k1, sz_pt=8.5, bold=True, color="334155")), meta_cols[0], fill="F8FAF9", pad_tb=45, pad_lr=80),
                _tc(_para(_runs(v1 or "—", sz_pt=8.5, color="111111")), meta_cols[1], pad_tb=45, pad_lr=80),
                _tc(_para(_runs(k2, sz_pt=8.5, bold=True, color="334155")), meta_cols[2], fill="F8FAF9", pad_tb=45, pad_lr=80),
                _tc(_para(_runs(v2 or "—", sz_pt=8.5, bold=v2_bold, color=v2_color)), meta_cols[3], pad_tb=45, pad_lr=80),
            )

        meta_rows = [
            _kv_row("Company:", doc.get("customer") or "—", "Date / Time:", dt_str),
            _kv_row("EUT:", doc.get("product") or "—", "M/N:", doc.get("model") or "—"),
            _kv_row("Limit:", doc.get("limitAName") or doc.get("limitId") or "—", "Phase / Probe:", doc.get("line") or "L 相"),
            _kv_row("Power:", doc.get("voltage") or "—", "Env (T/H/P):", thp),
            _kv_row("Test Mode:", doc.get("formatName") or "—", "Test Result:", res_text, v2_bold=True, v2_color=res_color),
            "<w:tr>%s%s</w:tr>" % (
                _tc(_para(_runs("Note:", sz_pt=8.5, bold=True, color="334155")), meta_cols[0], fill="F8FAF9", pad_tb=45, pad_lr=80),
                _tc(_para(_runs(doc.get("note") or "—", sz_pt=8.5, color="111111")), sum(meta_cols[1:]), span=3, pad_tb=45, pad_lr=80),
            ),
        ]
        body_parts.append(_tbl(meta_cols, meta_rows, grid_bdr))
        body_parts.append(_para("", before_pt=0, after_pt=4, line_pt=4))

        # 4) 频谱图外框 + 高清 PNG
        plot_bytes = _decode_plot_png(plots[idx] if idx < len(plots) else "")
        if plot_bytes:
            pw, ph = _png_size(plot_bytes)
            target_w_pt = 526.0
            target_h_pt = min(232.0, target_w_pt * (float(ph) / float(pw)))
            p_rid = _add_image(plot_bytes, "plot_%d.png" % idx)
            plot_inner = _para(_drawing(p_rid, next_docpr, target_w_pt, target_h_pt, "plot_%d.png" % idx), align="center")
            next_docpr += 1
        else:
            plot_inner = _para(_runs("（无频谱图）", sz_pt=8.5, color="64748B"), align="center")
        plot_row = "<w:tr>%s</w:tr>" % _tc(plot_inner, CONTENT_WIDTH, pad_tb=30, pad_lr=30)
        body_parts.append(_tbl([CONTENT_WIDTH], [plot_row], grid_bdr))
        body_parts.append(_para("", before_pt=0, after_pt=3, line_pt=3))

        # 5) 10 列离散数据表
        data_cols = [540, 1260, 1140, 960, 1140, 1140, 1140, 1080, 1080, 1292]
        headers = [
            "No.", "Frequency\n(MHz)", "Reading\n(dBμV)", "Factor\n(dB)",
            "Level\n(dBμV)", "Limit\n(dBμV)", "Margin\n(dB)", "Detector", "P/F", "Remark",
        ]
        hdr_cells = "".join(
            _tc(_para(_runs(h, sz_pt=8.0, bold=True, color="0F172A"), align="center"), data_cols[i], fill="F1F5F3", pad_tb=30, pad_lr=25)
            for i, h in enumerate(headers)
        )
        data_rows = ["<w:tr><w:trPr><w:tblHeader/></w:trPr>%s</w:tr>" % hdr_cells]

        def _fmt2(val, default: str = "") -> str:
            if val is None or val == "":
                return default
            try:
                return "%.2f" % float(val)
            except Exception:
                return str(val)

        if marks:
            worst_mi = -1
            worst_mg = float("inf")
            for idx_m, mk_item in enumerate(marks, 1):
                try:
                    if mk_item.get("margin") is not None and mk_item.get("margin") != "":
                        mg_v = float(mk_item.get("margin"))
                        if mg_v < worst_mg:
                            worst_mg = mg_v
                            worst_mi = idx_m
                except Exception:
                    pass
            for mi, m in enumerate(marks, 1):
                decision = point_result(m)
                is_fail = decision is False
                try:
                    mg_num = float(m.get("margin")) if (m.get("margin") is not None and m.get("margin") != "") else None
                    is_neg_margin = mg_num is not None and mg_num < 0
                except Exception:
                    mg_num = None
                    is_neg_margin = False
                m_color = "B91C1C" if is_neg_margin else "0C6B47"
                pf_txt = "—" if decision is None else "FAIL" if is_fail else "PASS"
                pf_color = "B91C1C" if is_fail else "0C6B47"
                try:
                    freq_txt = "%.4f" % float(m.get("f") or 0)
                except Exception:
                    freq_txt = str(m.get("f") or "")
                raw_val = m.get("raw") if m.get("raw") is not None else m.get("actual")
                fac_val = m.get("factor") if m.get("factor") is not None else 0.0
                rmk = ("*" if mi == worst_mi else "") + (
                    "x" if (is_fail or is_neg_margin)
                    else ("!" if (mg_num is not None and mg_num < 6) else "")
                )
                vals = [
                    (str(mi), False, "111111"),
                    (freq_txt, False, "111111"),
                    (_fmt2(raw_val), False, "111111"),
                    (_fmt2(fac_val, "0.00"), False, "111111"),
                    (_fmt2(m.get("actual")), True, "111111"),
                    (_fmt2(m.get("limit")), False, "111111"),
                    (_fmt2(m.get("margin")), True, m_color),
                    (str(m.get("det") or "PK"), False, "111111"),
                    (pf_txt, True, pf_color),
                    (rmk, True, "111111"),
                ]
                cells = "".join(
                    _tc(_para(_runs(txt, sz_pt=8.0, bold=bld, color=clr), align="center"), data_cols[ci], pad_tb=24, pad_lr=25)
                    for ci, (txt, bld, clr) in enumerate(vals)
                )
                data_rows.append("<w:tr>%s</w:tr>" % cells)
        else:
            data_rows.append(
                "<w:tr>%s</w:tr>"
                % _tc(
                    _para(_runs("暂无离散 Mark / 终测数据点", sz_pt=8.0, color="64748B"), align="center"),
                    sum(data_cols),
                    span=10,
                    pad_tb=60,
                    pad_lr=40,
                )
            )
        body_parts.append(_tbl(data_cols, data_rows, grid_bdr))
        body_parts.append(_para("", before_pt=0, after_pt=4, line_pt=4))

        # 6) 虚线页脚
        eng = doc.get("operator") or meta.get("engineer") or "________"
        sig_runs = _runs("Engineer Signature: ", sz_pt=8.5, color="334155") + _runs("  %s  " % eng, sz_pt=8.5, color="0F172A", underline=True)
        ft_row = "<w:tr>%s%s</w:tr>" % (
            _tc(_para(_runs("*:Maximum data   x:Over limit   !:over margin", sz_pt=8.5, color="334155")), 6572, pad_tb=55, pad_lr=20),
            _tc(_para(sig_runs, align="right"), 4200, pad_tb=55, pad_lr=20),
        )
        body_parts.append(_tbl([6572, 4200], [ft_row], _borders(top=("dashed", 4, "CBD5E1"))))

    return _package_docx(body_parts, media_files, rels)


def _package_docx(body_parts, media_files, rels, margin_twips=567):
    sect_pr = (
        "<w:sectPr>"
        '<w:pgSz w:w="11906" w:h="16838"/>'
        f'<w:pgMar w:top="{margin_twips}" w:right="{margin_twips}" w:bottom="{margin_twips}" w:left="{margin_twips}" '
        'w:header="284" w:footer="284" w:gutter="0"/>'
        "</w:sectPr>"
    )
    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="%s" xmlns:r="%s" xmlns:wp="%s" xmlns:a="%s" xmlns:pic="%s">'
        "<w:body>%s%s</w:body>"
        "</w:document>" % (W_NS, R_NS, WP_NS, A_NS, PIC_NS, "".join(body_parts), sect_pr)
    )

    doc_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="%s">%s</Relationships>'
        % (
            PKG_REL,
            "".join(
                '<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="%s"/>'
                % (rid, _x(target))
                for rid, target in rels
            ),
        )
    )

    pkg_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="%s">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        "</Relationships>" % PKG_REL
    )

    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Default Extension="png" ContentType="image/png"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        "</Types>"
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types_xml.encode("utf-8"))
        zf.writestr("_rels/.rels", pkg_rels_xml.encode("utf-8"))
        zf.writestr("word/document.xml", document_xml.encode("utf-8"))
        zf.writestr("word/_rels/document.xml.rels", doc_rels_xml.encode("utf-8"))
        for fname, data, _ in media_files:
            zf.writestr("word/media/" + fname, data)
    return buf.getvalue()
