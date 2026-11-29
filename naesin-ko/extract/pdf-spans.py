#!/usr/bin/env python3
"""WB 국어브레인 — PDF → span JSON (추출 파이프라인 1단계)

  python3 naesin-ko/extract/pdf-spans.py <PDF> [> spans.json]
  python3 naesin-ko/extract/pdf-spans.py <PDF> --colors   # 색 분포만 본다(새 출판사 자료 점검)

왜 이 단계가 따로 있나:
  족보닷컴 자료의 **빈칸 정답은 흰색(#ffffff)·연회색(#e5e5e5) 텍스트로 지면에 이미 있다.**
  학생용 지면과 선생님용 지면의 텍스트 레이어가 같고, 눈에 안 보이게 색만 바꿔 둔 것이다.
  그래서 "학생용/선생님용을 이미지로 대조한다"가 아니라 **색으로 가른다** — 이게 검수 비용을
  가장 크게 줄이는 지점이다(기획서 §7 난점 표를 이 발견으로 갱신했다).

  색 정보는 pdftotext가 주지 않아 PyMuPDF가 필요하다. 이 스크립트는 **오프라인 도구**이고
  앱·CI는 건드리지 않는다(저장소의 '외부 의존성 없음' 규칙은 브라우저 코드 규칙이다).

준비:  pip install pymupdf

출력(JSON): { file, pages:[ { no, width, height, lines:[ { y, spans:[ {x, w, size, color, text} ] } ] } ] }
  - 같은 행(y 근사)의 span을 x 순으로 묶어 둔다 — 다음 단계가 행 단위로 읽는다.
  - 색은 '#rrggbb' 문자열. hidden 판정은 다음 단계 몫이다(자료마다 색이 다를 수 있어
    여기서 버리지 않는다 — 원문 보존).
"""
import json
import re
import sys

try:
    import pymupdf
except ImportError:  # 옛 이름
    try:
        import fitz as pymupdf
    except ImportError:
        sys.exit("PyMuPDF가 필요합니다:  pip install pymupdf")

ROW_TOL = 3.0   # 같은 행으로 볼 y 오차(pt). 첨자·괄호가 미세하게 어긋난다.
PRIVATE_USE = re.compile(r"[\uE000-\uF8FF\U000F0000-\U000FFFFD\U00100000-\U0010FFFD]")
HCR_FONTS = {"HCRBatang", "HCRBatang-Bold", "HCRDotum", "HCRDotum-Bold"}

# 지면에서 확인한 HCR 글꼴의 미등록 CID. 네모 속 숫자·영문은 대괄호로 표시한다.
CID_SYMBOLS = {
    0xE056: "↳", 0xE057: "↴", 0xE5A4: "↳", 0xE760: "↳", 0xE761: "↴",
    0xE05F: "↓", 0xE5A8: "↓", 0xE5AD: "↓", 0xE769: "↓",
    0xE313: "◆", 0xE38A: "◆", 0xE85F: "◇", 0xE861: "◆",
    0xE0FE: "[예]", 0xE64C: "[예]", 0xE696: "(예)", 0xE808: "[예]", 0xE852: "(예)",
    0xEC3E: "『", 0xEC3F: "』",
    **{start + i: f"[{i + 1}]" for start, count in [(0xE2D5, 9), (0xE823, 9), (0xE9DF, 4)]
       for i in range(count)},
    0xE9E5: "[7]", 0xE9E6: "[8]", 0xE9E7: "[9]",
    **dict(zip(range(0xE2F2, 0xE2F7), "❶❷❸❹❺")),
    **dict(zip(range(0xE19F, 0xE1A3), "㉠㉡㉢㉣")),
    **dict(zip(range(0xE6ED, 0xE6F1), "㉠㉡㉢㉣")),
    0xE724: "[A]", 0xE725: "[B]", 0xE8E0: "[A]", 0xE8E1: "[B]",
}

# 지면에서 확인한 옛한글을 KTUG의 공개 대응표에서 첫가끝 자모로 대조했다.
# 옛한글 PUA와 미등록 CID의 숫자가 겹치므로 서로 대체해서는 안 된다.
# https://github.com/mete0r/hypua2jamo/blob/master/data/hypua2jamocomposed.txt
HANYANG_JAMO = {
    0xE1A7: "\u1100\u119E", 0xE1AA: "\u1100\u119E\u11AB", 0xE283: "\u1102\u119E",
    0xE38A: "\u1103\u119E", 0xE3A8: "\u1103\u11A1", 0xE46C: "\u1105\u119E",
    0xE470: "\u1105\u119E\u11AF", 0xE560: "\u1106\u119E", 0xE566: "\u1106\u119E\u11AF",
    0xE64A: "\u1107\u119E", 0xE6D7: "\u1120\u1173", 0xE75D: "\u1121\u116E",
    0xE904: "\u1109\u1167\u11F0", 0xE97D: "\u1109\u119E", 0xE999: "\u1109\u11A1",
    0xEBE1: "\u110A\u11A1", 0xEF1B: "\u1145\u1165\u11AB", 0xF152: "\u114C\u1174",
    0xF258: "\u110D\u119E\u11BC", 0xF341: "\u110E\u119E", 0xF537: "\u1112\u119E",
    0xF544: "\u1112\u119E\u11D9",
    0xF5EA: "\u1159\u1161\u11AB",
}


def glyph_at(font, origin):
    return font, round(origin[0], 1), round(origin[1], 1)


def restore_private_char(char, glyphs):
    if len(glyphs) != 1:
        return char
    unicode_point, glyph_id = next(iter(glyphs))
    point = ord(char)
    if unicode_point == 0xFFFD and glyph_id == point:
        return CID_SYMBOLS.get(point, char)
    if unicode_point == point and glyph_id > 0:
        return HANYANG_JAMO.get(point, char)
    return char


def private_text(page, blocks):
    """PUA가 있는 쪽만 좌표로 실제 글리프의 코드·글꼴을 대조한다."""
    if not any(PRIVATE_USE.search(s["text"])
               for b in blocks for line in b.get("lines", []) for s in line["spans"]):
        return blocks
    glyphs = {}
    for trace in page.get_texttrace():
        if trace["font"] not in HCR_FONTS or trace["type"] == 3:
            continue
        for unicode_point, glyph_id, origin, _ in trace["chars"]:
            key = glyph_at(trace["font"], origin)
            glyphs.setdefault(key, set()).add((unicode_point, glyph_id))
    raw = page.get_text("rawdict")["blocks"]
    for b in raw:
        for line in b.get("lines", []):
            for span in line["spans"]:
                font = span["font"]
                span["text"] = "".join(
                    restore_private_char(c["c"], glyphs.get(glyph_at(font, c["origin"]), ()))
                    if PRIVATE_USE.fullmatch(c["c"]) else c["c"] for c in span["chars"]
                )
    return raw


def extract(path):
    doc = pymupdf.open(path)
    pages = []
    for pno, page in enumerate(doc, start=1):
        raw = []
        for block in private_text(page, page.get_text("dict")["blocks"]):
            for line in block.get("lines", []):
                for s in line["spans"]:
                    text = s["text"]
                    if not text.strip():
                        continue
                    x0, y0, x1, y1 = s["bbox"]
                    raw.append({
                        "x": round(x0, 1), "w": round(x1 - x0, 1), "y": round(y0, 1),
                        "size": round(s["size"], 1),
                        "color": "#%06x" % s["color"],
                        "text": text,
                    })
        raw.sort(key=lambda r: (r["y"], r["x"]))

        lines = []
        for r in raw:
            if lines and abs(r["y"] - lines[-1]["y"]) <= ROW_TOL:
                lines[-1]["spans"].append(r)
            else:
                lines.append({"y": r["y"], "spans": [r]})
        for ln in lines:
            ln["spans"].sort(key=lambda s: s["x"])
            for s in ln["spans"]:
                del s["y"]
        pages.append({
            "no": pno,
            "width": round(page.rect.width, 1),
            "height": round(page.rect.height, 1),
            "lines": lines,
            # 일부 상품은 원문자 선지·정답을 작은 그림으로 찍는다. 픽셀은 내보내지 않고
            # 같은 그림인지와 지면 위치만 전달해 다음 단계가 반복 순서로 대조한다.
            "images": [{"x": round(i["bbox"][0], 1), "y": round(i["bbox"][1], 1),
                        "w": round(i["bbox"][2] - i["bbox"][0], 1),
                        "h": round(i["bbox"][3] - i["bbox"][1], 1),
                        "digest": i["digest"].hex()} for i in page.get_image_info(hashes=True)],
        })
    return {"file": path.split("/")[-1], "pages": pages}


def colors(doc):
    """색 → (span 수, 예시 글자). 새 출판사 자료를 받으면 이걸 먼저 본다 —
    '안 보이는 색'이 #ffffff 가 아닐 수 있고, 그러면 build-ihae 의 PALE 을 넓혀야 한다."""
    tally = {}
    for page in doc["pages"]:
        for line in page["lines"]:
            for s in line["spans"]:
                c = tally.setdefault(s["color"], {"n": 0, "sample": ""})
                c["n"] += 1
                if not c["sample"]:
                    c["sample"] = s["text"].strip()[:20]
    rows = sorted(tally.items(), key=lambda kv: -kv[1]["n"])
    return "\n".join("%s  %6d  %s" % (c, v["n"], v["sample"]) for c, v in rows)


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        sys.exit(__doc__)
    doc = extract(args[0])
    if "--colors" in args:
        print(colors(doc))
    else:
        print(json.dumps(doc, ensure_ascii=False))
