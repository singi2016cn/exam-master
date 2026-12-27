"""将已有的 2026 初级会计考纲、考点地图与 98 题题库导入网站数据库。"""
from __future__ import annotations

import re
from pathlib import Path

from db import connect, jdump, now_iso, uid

BASE_DIR = Path(__file__).resolve().parent
SEED = BASE_DIR / "seed"
BANK = SEED

SUBJECTS = [
    {
        "id": "exam-jjfjc",
        "name": "经济法基础（2026 考纲）",
        "subject": "经济法基础",
        "description": "依据财政部 2026 年度考试大纲与配套自编教材、原创题库构建；含增值税、消费税、所得税、财产行为税、税收征管、劳动合同与社会保险。",
        "duration_min": 75,
        "pass_score": 60,
        "partial_multi": 0,
        "bank": BANK / "经济法基础-题库.md",
        "prefix": "JJ",
        "syllabus_file": SEED / "2026年度考试大纲_文字版.txt",
    },
    {
        "id": "exam-cjkjsw",
        "name": "初级会计实务（2026 考纲）",
        "subject": "初级会计实务",
        "description": "依据财政部 2026 年度考试大纲与配套自编教材、原创题库构建；含会计基础、资产、负债、所有者权益、收入费用利润、财务报告、成本核算与政府会计。",
        "duration_min": 105,
        "pass_score": 60,
        "partial_multi": 0,
        "bank": BANK / "初级会计实务-题库.md",
        "prefix": "SW",
        "syllabus_file": SEED / "2026年度考试大纲_文字版.txt",
    },
]

HEAD_RE = re.compile(r"^###\s+([A-Z]{2}-\d{3})\s*｜\s*(K\d{3})\s*｜\s*(\S+)\s*｜\s*难度\s*(\d)")
OPT_RE = re.compile(r"^-\s+([A-D])\.\s*(.+)$")


def parse_bank(path: Path) -> list[dict]:
    lines = path.read_text(encoding="utf-8").splitlines()
    questions = []
    cur = None
    mode = None
    for line in lines:
        s = line.strip()
        m = HEAD_RE.match(s)
        if m:
            if cur:
                questions.append(cur)
            cur = {
                "code": m.group(1),
                "kp_code": m.group(2),
                "qtype": m.group(3),
                "difficulty": int(m.group(4)),
                "stem": "",
                "options": [],
                "answer": "",
                "explanation": "",
                "source": "",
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
    import json

    state_path = SEED / "state.json"
    meta = {p["id"]: p for p in json.loads(state_path.read_text(encoding="utf-8"))["points"]}
    ts = now_iso()

    with connect() as conn:
        for sub in SUBJECTS:
            exam_id = sub["id"]
            conn.execute(
                "INSERT OR REPLACE INTO exams(id,name,subject,description,duration_min,pass_score,"
                "partial_multi,source_urls,source_notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (
                    exam_id, sub["name"], sub["subject"], sub["description"],
                    sub["duration_min"], sub["pass_score"], sub["partial_multi"],
                    jdump(["https://kjs.mof.gov.cn/gongzuodongtai/202512/P020251225378678530611.pdf"]),
                    "财政部 2026 年度考试大纲 + 自编教材 + 原创题库",
                    ts, ts,
                ),
            )
            qs = parse_bank(sub["bank"])
            kp_codes = sorted({q["kp_code"] for q in qs})
            created_kps = {}
            for code in kp_codes:
                info = meta.get(code, {})
                kp_id = f"{exam_id}-{code}"
                created_kps[code] = kp_id
                conn.execute(
                    "INSERT OR REPLACE INTO knowledge_points(id,exam_id,code,name,module,weight,difficulty,"
                    "level,mastery,ease,streak,lapses,reps,due,last_result,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        kp_id, exam_id, code, info.get("name", code),
                        info.get("module", sub["subject"]),
                        int(info.get("weight", 3)), int(info.get("difficulty", 2)), "掌握",
                        0, 2.5, 0, 0, 0, "", "", ts,
                    ),
                )
            for q in qs:
                qtype = q["qtype"]
                score = 2 if qtype in ("单选", "多选") else 1
                conn.execute(
                    "INSERT OR REPLACE INTO questions(id,exam_id,code,kp_id,qtype,difficulty,stem,"
                    "options_json,answer,explanation,source,score,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        f"{exam_id}-{q['code']}", exam_id, q["code"], created_kps[q["kp_code"]],
                        qtype, q["difficulty"], q["stem"], jdump(q["options"]), q["answer"],
                        q["explanation"], q["source"], score, ts,
                    ),
                )
            # 生成一份默认完整模拟卷（按真实考试题型配比的精简版）
            default_qs = [dict(q, id=f"{exam_id}-{q['code']}", kp_id=created_kps[q["kp_code"]],
                               score=2 if q["qtype"] in ("单选", "多选") else 1) for q in qs]
            total = sum(q["score"] for q in default_qs)
            conn.execute(
                "INSERT OR REPLACE INTO papers(id,exam_id,title,kind,total_score,duration_min,"
                "questions_json,focus_kps_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
                (
                    "paper-" + exam_id, exam_id, sub["subject"] + " · 全考点摸底卷", "mock",
                    total, sub["duration_min"], jdump(default_qs), jdump(list(created_kps.values())), ts,
                ),
            )
            # 写入考纲快照
            syllabus_text = ""
            if sub["syllabus_file"].exists():
                text = sub["syllabus_file"].read_text(encoding="utf-8", errors="replace")
                start = text.find("初级会计专业技术资格考试大纲")
                syllabus_text = (text[start:start + 12000] if start >= 0 else text[:12000])
            modules = []
            for code, kp_id in created_kps.items():
                info = meta.get(code, {})
                modules.append({"code": code, "name": info.get("name", code),
                                "module": info.get("module", ""), "level": "掌握"})
            conn.execute(
                "INSERT OR REPLACE INTO syllabi(id,exam_id,title,source,content,modules_json,generated_by,created_at)"
                " VALUES(?,?,?,?,?,?,?,?)",
                (
                    "syllabi-" + exam_id, exam_id, sub["subject"] + " · 2026 考纲与考点地图",
                    "财政部官方 2026 大纲 + 自编教材", syllabus_text, jdump(modules), "local", ts,
                ),
            )
            print(f"{exam_id}: {len(created_kps)} 个考点, {len(qs)} 道题, 总分 {total}")


if __name__ == "__main__":
    main()
