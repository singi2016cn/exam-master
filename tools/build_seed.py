#!/usr/bin/env python3
"""辅助脚本：从 seed/ 原始资料与题库生成前端直接读取的 data/seed.json。

仅用于离线维护内置数据，系统运行时不需要 Python。
用法：python3 tools/build_seed.py
"""
from __future__ import annotations

import json
import re
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
SEED = BASE / "seed"
OUT = BASE / "data" / "seed.json"

HEAD_RE = re.compile(r"^###\s+([A-Z]{2}-\d{3})\s*｜\s*(K\d{3})\s*｜\s*(\S+)\s*｜\s*难度\s*(\d)")
OPT_RE = re.compile(r"^-\s+([A-D])\.\s*(.+)$")

SUBJECTS = [
    {
        "id": "exam-jjfjc",
        "name": "经济法基础（2026 考纲）",
        "subject": "经济法基础",
        "description": "依据财政部 2026 年度考试大纲与配套自编教材、原创题库构建；含增值税、消费税、所得税、财产行为税、税收征管、劳动合同与社会保险。",
        "duration_min": 75,
        "pass_score": 60,
        "partial_multi": 0,
        "bank": "经济法基础-题库.md",
    },
    {
        "id": "exam-cjkjsw",
        "name": "初级会计实务（2026 考纲）",
        "subject": "初级会计实务",
        "description": "依据财政部 2026 年度考试大纲与配套自编教材、原创题库构建；含会计基础、资产、负债、所有者权益、收入费用利润、财务报告、成本核算与政府会计。",
        "duration_min": 105,
        "pass_score": 60,
        "partial_multi": 0,
        "bank": "初级会计实务-题库.md",
    },
]


def parse_bank(path: Path) -> list[dict]:
    """解析 Markdown 题库，返回题目字典列表。"""
    questions = []
    cur = None
    mode = None
    for line in path.read_text(encoding="utf-8").splitlines():
        s = line.strip()
        m = HEAD_RE.match(s)
        if m:
            if cur:
                questions.append(cur)
            cur = {
                "code": m.group(1), "kp_code": m.group(2), "qtype": m.group(3),
                "difficulty": int(m.group(4)), "stem": "", "options": [],
                "answer": "", "explanation": "", "source": "",
            }
            mode = None
            continue
        if cur is None:
            continue
        if s.startswith("**题干**："):
            cur["stem"] = s.replace("**题干**：", "", 1).strip()
            mode = None
        elif s.startswith("**答案："):
            am = re.search(r"\*\*答案：([A-D]+)\*\*", s)
            if am:
                cur["answer"] = am.group(1)
            mode = None
        elif s.startswith("**解析**："):
            cur["explanation"] = s.replace("**解析**：", "", 1).strip()
            mode = "explain"
        elif s.startswith("**出处**："):
            cur["source"] = s.replace("**出处**：", "", 1).strip()
            mode = None
        elif mode == "explain" and s and not s.startswith("**") and not s.startswith("###"):
            cur["explanation"] += "\n" + s
        else:
            om = OPT_RE.match(s)
            if om:
                cur["options"].append({"key": om.group(1), "text": om.group(2).strip()})
                mode = "options"
    if cur:
        questions.append(cur)
    return [q for q in questions if q["stem"] and q["answer"] and q["options"]]


def main() -> None:
    meta = {p["id"]: p for p in json.loads((SEED / "state.json").read_text(encoding="utf-8"))["points"]}
    syllabus_text = (SEED / "2026年度考试大纲_文字版.txt").read_text(encoding="utf-8", errors="replace")
    start = syllabus_text.find("初级会计专业技术资格考试大纲")
    syllabus_snippet = syllabus_text[start:start + 12000] if start >= 0 else syllabus_text[:12000]

    exams = []
    for sub in SUBJECTS:
        qs = parse_bank(SEED / sub["bank"])
        kp_codes = sorted({q["kp_code"] for q in qs})
        kps = []
        for code in kp_codes:
            info = meta.get(code, {})
            kps.append({
                "id": f"{sub['id']}-{code}", "exam_id": sub["id"], "code": code,
                "name": info.get("name", code), "module": info.get("module", sub["subject"]),
                "weight": int(info.get("weight", 3)), "difficulty": int(info.get("difficulty", 2)),
                "level": "掌握", "mastery": 0, "ease": 2.5, "streak": 0,
                "lapses": 0, "reps": 0, "due": "", "last_result": "",
            })
        kp_by_code = {k["code"]: k["id"] for k in kps}
        questions = []
        for q in qs:
            qtype = q["qtype"]
            questions.append({
                "id": f"{sub['id']}-{q['code']}", "exam_id": sub["id"], "code": q["code"],
                "kp_id": kp_by_code[q["kp_code"]], "qtype": qtype,
                "difficulty": q["difficulty"], "stem": q["stem"], "options": q["options"],
                "answer": q["answer"], "explanation": q["explanation"], "source": q["source"],
                "score": 2 if qtype in ("单选", "多选") else 1,
            })
        exam = dict(sub)
        exam["source_urls"] = ["https://kjs.mof.gov.cn/gongzuodongtai/202512/P020251225378678530611.pdf"]
        exam["source_notes"] = "财政部 2026 年度考试大纲 + 自编教材 + 原创题库"
        exam["created_at"] = "2026-12-27T00:00:00"
        exam["updated_at"] = "2026-12-27T00:00:00"
        exam["knowledge_points"] = kps
        exam["questions"] = questions
        exam["syllabus"] = {
            "id": "syllabi-" + sub["id"], "exam_id": sub["id"],
            "title": sub["subject"] + " · 2026 考纲与考点地图",
            "source": "财政部官方 2026 大纲 + 自编教材",
            "content": "# " + sub["subject"] + " · 2026 考纲与考点地图\n\n" + syllabus_snippet,
            "modules": [{"code": k["code"], "name": k["name"], "module": k["module"],
                         "level": "掌握"} for k in kps],
            "generated_by": "local",
        }
        default_qs = [dict(q) for q in questions]
        exam["papers"] = [{
            "id": "paper-" + sub["id"], "exam_id": sub["id"],
            "title": sub["subject"] + " · 全考点摸底卷", "kind": "mock",
            "total_score": sum(q["score"] for q in default_qs),
            "duration_min": sub["duration_min"], "questions": default_qs,
            "focus_kps": [k["id"] for k in kps], "created_at": "2026-12-27T00:00:00",
        }]
        exams.append(exam)

    seed = {"version": 1, "generated": "2026-12-27", "syllabus_text": syllabus_snippet, "exams": exams}
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(seed, ensure_ascii=False), encoding="utf-8")
    print("seed built:", OUT, len(exams), "exams,",
          sum(len(e["questions"]) for e in exams), "questions,",
          sum(len(e["knowledge_points"]) for e in exams), "knowledge points")


if __name__ == "__main__":
    main()
