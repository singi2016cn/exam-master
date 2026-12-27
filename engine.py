"""核心引擎：内置大纲搜索/生成、内置组卷、判分与掌握度演进、错题专项、场景还原与 issue 反馈。

学习/考试全程离线；仅当用户主动提交错误反馈并配置本地 token 时，才调用 GitHub API 自动建单。
"""
from __future__ import annotations

import json
import os
import random
import re
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta
from pathlib import Path
from urllib.parse import quote

from db import DATA_DIR, connect, jdump, jload, now_iso, uid

BASE = Path(__file__).resolve().parent
SEED = BASE / "seed"
LOCAL_SYLLABUS = SEED / "2026年度考试大纲_文字版.txt"
LOCAL_RULES = SEED / "2026年初级会计考试规则与题型分值.md"
LOCAL_BOOKS = [
    SEED / "《初级会计实务》自编教材（2026版）.md",
    SEED / "《经济法基础》自编教材（2026版）.md",
]
ISSUE_REPO = "singi2016cn/exam-master"

QTYPES = ("单选", "多选", "判断")
MASTERED_LEVEL = 5  # 掌握度 5 且连续答对 2 次且无未解决错题 = 完全掌握


# --------------------------------------------------------------------------- #
# 大纲自动搜索 / 生成（仅检索项目内置资料与用户粘贴的本地文本）
# --------------------------------------------------------------------------- #

BUILTIN_SOURCES = [
    ("2026 年度初级会计考试大纲（文字版）", "local://2026-cj-syllabus.txt", LOCAL_SYLLABUS,
     ["会计", "初级", "增值税", "经济法", "实务", "税法", "大纲"]),
    ("2026 考试规则与题型分值", "local://2026-rules.md", LOCAL_RULES,
     ["会计", "初级", "题型", "分值", "规则", "考试"]),
    ("《初级会计实务》自编教材（2026版）", "local://book-cjkjsw.md", LOCAL_BOOKS[0],
     ["会计", "初级", "实务", "资产", "负债", "收入", "报表", "成本"]),
    ("《经济法基础》自编教材（2026版）", "local://book-jjfjc.md", LOCAL_BOOKS[1],
     ["会计", "初级", "经济法", "增值税", "消费税", "所得税", "劳动合同", "支付结算"]),
]


def search_syllabus(query: str, urls: list[str] | None = None, extra_text: str = "") -> dict:
    """按关键词检索内置资料库，并可合并用户粘贴的本地文本；全程离线。"""
    query = (query or "").strip()
    sources, texts = [], []
    keywords = query or "初级 会计"
    for title, uri, path, tags in BUILTIN_SOURCES:
        matched = any(k in keywords for k in tags) or any(k in query for k in tags)
        if not matched or not path.exists():
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        sources.append({"title": title, "url": uri, "kind": "内置资料",
                        "chars": len(text), "status": "ok", "error": "", "excerpt": text[:600]})
        texts.append(text)
    if not sources:
        # 未匹配内置资料关键词时，仍提供内置资料概览供兜底，保证离线可用
        for title, uri, path, _ in BUILTIN_SOURCES:
            if path.exists():
                text = path.read_text(encoding="utf-8", errors="replace")
                sources.append({"title": title, "url": uri, "kind": "内置资料",
                                "chars": len(text), "status": "ok", "error": "", "excerpt": text[:600]})
                texts.append(text)
    extra = (extra_text or "").strip()
    if extra:
        sources.insert(0, {"title": "用户粘贴的本地资料", "url": "local://pasted",
                           "kind": "本地粘贴", "chars": len(extra), "status": "ok",
                           "error": "", "excerpt": extra[:600]})
        texts.insert(0, extra)
    return {"query": query, "sources": sources, "text": "\n\n".join(texts)[:40000],
            "ok_count": sum(1 for s in sources if s["status"] == "ok"),
            "offline": True}


def _local_syllabus_from_text(text: str, exam_name: str) -> dict:
    """离线规则引擎：从资料正文抽取章节与考点行，生成结构化大纲。"""
    modules, seen = [], set()
    cur = None
    for line in (text or "").splitlines():
        s = line.strip()
        ch = re.match(r"^(?:#+\s*)?(第[一二三四五六七八九十百]+[章节篇])\s*(.+)?$", s)
        if ch:
            title = (ch.group(1) + (" " + ch.group(2).strip() if ch.group(2) else "")).strip()
            if title not in seen:
                seen.add(title)
                cur = {"name": title, "level": "掌握", "points": []}
                modules.append(cur)
            continue
        if cur is not None:
            pt = re.match(r"^(?:[-*·]|\d+[.、)）])\s*\[?(掌握|熟悉|了解)\]?\s*[:：]?\s*(.{2,40})$", s)
            if pt and pt.group(2).strip() not in {p["name"] for p in cur["points"]}:
                cur["points"].append({"name": pt.group(2).strip(), "level": pt.group(1) or "掌握"})
    if not modules:
        modules = [
            {"name": "基础概念与体系", "level": "熟悉", "points": [
                {"name": exam_name + "·基本概念与适用范围", "level": "熟悉"},
                {"name": exam_name + "·核心原则与框架", "level": "掌握"}]},
            {"name": "核心规则与计算", "level": "掌握", "points": [
                {"name": exam_name + "·核心规则应用", "level": "掌握"},
                {"name": exam_name + "·典型计算与分录", "level": "掌握"}]},
            {"name": "易混易错与综合", "level": "掌握", "points": [
                {"name": exam_name + "·易混辨析", "level": "掌握"},
                {"name": exam_name + "·综合案例分析", "level": "掌握"}]},
        ]
    return {"title": exam_name + " · 自动生成考试大纲", "modules": modules,
            "generated_by": "local"}


def generate_syllabus(exam_id: str, source_text: str = "", use_ai: bool = False) -> dict:
    """从内置资料或粘贴文本生成结构化大纲与考点。"""
    with connect() as conn:
        exam = conn.execute("SELECT * FROM exams WHERE id=?", (exam_id,)).fetchone()
        if not exam:
            raise KeyError("考试不存在")
    exam_name = exam["name"]
    data = _local_syllabus_from_text(source_text or "", exam_name)

    ts = now_iso()
    sid = uid("syl-")
    md = ["# " + data["title"], "", "> 生成方式：内置离线规则引擎", ""]
    for m in data["modules"]:
        md.append("## " + m["name"] + "【" + m.get("level", "掌握") + "】")
        for p in m.get("points", []):
            md.append("- [" + p.get("level", "掌握") + "] " + p["name"])
        md.append("")

    with connect() as conn:
        conn.execute(
            "INSERT INTO syllabi(id,exam_id,title,source,content,modules_json,generated_by,created_at)"
            " VALUES(?,?,?,?,?,?,?,?)",
            (sid, exam_id, data["title"], "内置资料检索", "\n".join(md),
             jdump(data["modules"]), "local", ts),
        )
        existing = {r["name"]: r["id"] for r in conn.execute(
            "SELECT id,name FROM knowledge_points WHERE exam_id=?", (exam_id,))}
        created = 0
        for m in data["modules"]:
            for p in m.get("points", []):
                name = str(p.get("name", "")).strip()
                if not name or name in existing:
                    continue
                code = "K%03d" % (len(existing) + created + 1)
                while conn.execute("SELECT 1 FROM knowledge_points WHERE exam_id=? AND code=?",
                                   (exam_id, code)).fetchone():
                    code = "K%03d" % (int(code[1:]) + 1)
                kid = f"{exam_id}-{code}"
                conn.execute(
                    "INSERT INTO knowledge_points(id,exam_id,code,name,module,weight,difficulty,level,"
                    "mastery,ease,streak,lapses,reps,due,last_result,created_at)"
                    " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (kid, exam_id, code, name, m["name"], int(p.get("weight", 3)), 2,
                     p.get("level", "掌握"), 0, 2.5, 0, 0, 0, "", "", ts),
                )
                created += 1
        conn.execute("UPDATE exams SET updated_at=? WHERE id=?", (ts, exam_id))
    return {"id": sid, "title": data["title"], "content": "\n".join(md),
            "modules": data["modules"], "generated_by": "local", "new_points": created}


# --------------------------------------------------------------------------- #
# 内置智能组卷与按考点抽题
# --------------------------------------------------------------------------- #

def _question_dict(row) -> dict:
    d = dict(row)
    d["options"] = jload(d.pop("options_json", "[]"), [])
    return d


def generate_paper(exam_id: str, opts: dict) -> dict:
    """按考点掌握度与题型分布抽题组卷；wrong_focus 模式只围绕未掌握/错题考点。"""
    opts = opts or {}
    kind = opts.get("kind", "mock")
    title = (opts.get("title") or "").strip() or (
        "错题知识点专项卷" if kind == "wrong_focus" else "自动模拟卷")
    count = max(1, min(100, int(opts.get("count", 20))))
    qtypes = [t for t in opts.get("qtypes", []) if t in QTYPES] or list(QTYPES)
    kp_filter = set(opts.get("kp_ids") or [])
    difficulty = int(opts.get("difficulty", 0))
    seed = opts.get("seed")

    with connect() as conn:
        exam = conn.execute("SELECT * FROM exams WHERE id=?", (exam_id,)).fetchone()
        if not exam:
            raise KeyError("考试不存在")
        all_qs = [_question_dict(r) for r in conn.execute(
            "SELECT * FROM questions WHERE exam_id=?", (exam_id,))]
        kps = {r["id"]: dict(r) for r in conn.execute(
            "SELECT * FROM knowledge_points WHERE exam_id=?", (exam_id,))}
        wrong_counts = {}
        unresolved = {}
        for r in conn.execute("SELECT kp_id,count(*) c,sum(case when resolved=0 then 1 else 0 end) u "
                              "FROM wrong_records WHERE exam_id=? GROUP BY kp_id", (exam_id,)):
            wrong_counts[r["kp_id"]] = r["c"]
            unresolved[r["kp_id"]] = r["u"]

    target_kps = set(kp_filter)
    if kind == "wrong_focus" and not target_kps:
        # 有未解决错题时，只围绕这些错题对应知识点出专项卷；
        # 错题全部消解后，再自动转入其余未完全掌握（掌握度 < 5）的考点
        target_kps = {kid for kid, u in unresolved.items() if u > 0}
        if not target_kps:
            target_kps = {kid for kid, k in kps.items() if k["mastery"] < MASTERED_LEVEL}
        if not target_kps:
            target_kps = set(kps)

    pool = [q for q in all_qs if q["qtype"] in qtypes
            and (not kp_filter or q["kp_id"] in kp_filter)
            and (not target_kps or kind != "wrong_focus" or q["kp_id"] in target_kps)
            and (not difficulty or abs(q["difficulty"] - difficulty) <= 1)]
    if not pool:
        pool = [q for q in all_qs if (not kp_filter or q["kp_id"] in kp_filter)]
    if not pool:
        raise ValueError("题库为空，请先导入题目")

    def priority(q):
        k = kps.get(q["kp_id"], {})
        return (
            -20 * unresolved.get(q["kp_id"], 0)
            - 10 * wrong_counts.get(q["kp_id"], 0)
            - (MASTERED_LEVEL - k.get("mastery", 0)) * 3
            + k.get("reps", 0) * 0.2
        )

    rng = random.Random(seed)
    by_kp: dict[str, list[dict]] = {}
    for q in pool:
        by_kp.setdefault(q["kp_id"], []).append(q)
    for k in by_kp:
        by_kp[k].sort(key=lambda x: (priority(x), rng.random()))

    chosen, used = [], set()
    kp_order = sorted(by_kp, key=lambda kid: (priority(by_kp[kid][0]), rng.random()))
    idx = 0
    while len(chosen) < count and idx < count * 4:
        kid = kp_order[idx % len(kp_order)]
        candidates = [q for q in by_kp[kid] if q["id"] not in used and q["qtype"] in qtypes]
        if candidates:
            q = candidates[0]
            chosen.append(q)
            used.add(q["id"])
        idx += 1
    if len(chosen) < count:
        rest = [q for q in pool if q["id"] not in used]
        rng.shuffle(rest)
        rest.sort(key=lambda q: -priority(q))
        for q in rest[:count - len(chosen)]:
            chosen.append(q)
            used.add(q["id"])
    chosen.sort(key=lambda q: (QTYPES.index(q["qtype"]) if q["qtype"] in QTYPES else 9,
                               q["kp_id"], q["code"]))

    total = sum(float(q["score"]) for q in chosen)
    pid = uid("paper-")
    ts = now_iso()
    with connect() as conn:
        conn.execute(
            "INSERT INTO papers(id,exam_id,title,kind,total_score,duration_min,questions_json,"
            "focus_kps_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (pid, exam_id, title, kind, total, exam["duration_min"], jdump(chosen),
             jdump(sorted(target_kps if kind == "wrong_focus" else set(kp_filter))), ts),
        )
    return {"id": pid, "exam_id": exam_id, "title": title, "kind": kind,
            "total_score": total, "duration_min": exam["duration_min"],
            "question_count": len(chosen), "focus_kps": sorted(target_kps) if kind == "wrong_focus" else [],
            "created_at": ts}


def builtin_question_pack(exam_id: str, topic: str = "", count: int = 3, qtype: str = "单选") -> dict:
    """从内置题库按考点/关键词抽题并生成一份即练即做的练习卷。"""
    with connect() as conn:
        exam = conn.execute("SELECT * FROM exams WHERE id=?", (exam_id,)).fetchone()
        if not exam:
            raise KeyError("考试不存在")
        kps = {r["id"]: dict(r) for r in conn.execute(
            "SELECT * FROM knowledge_points WHERE exam_id=?", (exam_id,))}
        qs = [_question_dict(r) for r in conn.execute(
            "SELECT * FROM questions WHERE exam_id=?", (exam_id,))]
    kw = (topic or "").strip()
    if kw:
        matched_kps = {kid for kid, k in kps.items()
                       if kw in k["name"] or kw in k["module"]}
        matched = [q for q in qs if q["kp_id"] in matched_kps
                   or kw in q["stem"] or kw in q["explanation"] or kw in q["source"]]
        if not matched:
            raise ValueError("内置题库中未找到与「" + kw + "」相关的题目，可更换关键词或导入自有题目")
    else:
        matched = list(qs)
        matched_kps = set()
    if qtype in QTYPES:
        typed = [q for q in matched if q["qtype"] == qtype]
        if typed:
            matched = typed
    n = max(1, min(20, int(count or 3)))
    # 优先抽掌握度低、练得少的题
    matched.sort(key=lambda q: (kps.get(q["kp_id"], {}).get("mastery", 0),
                                kps.get(q["kp_id"], {}).get("reps", 0), q["code"]))
    picked = matched[:n]
    title = "内置精练 · " + (kw or "薄弱考点") + "（%d 题）" % len(picked)
    pid = uid("paper-")
    total = sum(float(q["score"]) for q in picked)
    ts = now_iso()
    with connect() as conn:
        conn.execute(
            "INSERT INTO papers(id,exam_id,title,kind,total_score,duration_min,questions_json,"
            "focus_kps_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (pid, exam_id, title, "mock", total, exam["duration_min"], jdump(picked),
             jdump(sorted({q["kp_id"] for q in picked})), ts),
        )
    return {"paper_id": pid, "title": title, "question_count": len(picked),
            "total_score": total, "topic": kw, "mode": "builtin"}


# --------------------------------------------------------------------------- #
# 判分、掌握度与错题记录
# --------------------------------------------------------------------------- #

def _normalize_answer(a) -> str:
    if isinstance(a, list):
        return "".join(sorted(str(x).strip().upper() for x in a if str(x).strip()))
    return "".join(sorted(str(a or "").strip().upper().replace(",", "").replace(" ", "")))


def start_attempt(paper_id: str, mode: str = "exam", source_report_id: str = "") -> dict:
    with connect() as conn:
        paper = conn.execute("SELECT * FROM papers WHERE id=?", (paper_id,)).fetchone()
        if not paper:
            raise KeyError("试卷不存在")
        ts = now_iso()
        deadline = (datetime.now() + timedelta(minutes=paper["duration_min"])).isoformat(timespec="seconds")
        aid = uid("att-")
        conn.execute(
            "INSERT INTO attempts(id,exam_id,paper_id,status,started_at,submitted_at,deadline_at,"
            "duration_min,answers_json,flagged_json,result_json,event_log_json,mode,source_report_id,updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (aid, paper["exam_id"], paper_id, "in_progress", ts, "", deadline,
             paper["duration_min"], "{}", "[]", "{}",
             jdump([{"t": ts, "action": "start", "paper_id": paper_id}]),
             mode, source_report_id, ts),
        )
        return {"id": aid, "exam_id": paper["exam_id"], "paper_id": paper_id,
                "started_at": ts, "deadline_at": deadline, "duration_min": paper["duration_min"]}


def get_attempt(aid: str) -> dict:
    with connect() as conn:
        att = conn.execute("SELECT * FROM attempts WHERE id=?", (aid,)).fetchone()
        if not att:
            raise KeyError("答题记录不存在")
        paper = conn.execute("SELECT * FROM papers WHERE id=?", (att["paper_id"],)).fetchone()
        exam = conn.execute("SELECT * FROM exams WHERE id=?", (att["exam_id"],)).fetchone()
        d = dict(att)
        d["answers"] = jload(d.pop("answers_json", "{}"), {})
        d["flagged"] = jload(d.pop("flagged_json", "[]"), [])
        d["result"] = jload(d.pop("result_json", "{}"), {})
        d["event_log"] = jload(d.pop("event_log_json", "[]"), [])
        d["paper"] = dict(paper) if paper else {}
        d["paper"]["questions"] = jload(d["paper"].get("questions_json", "[]"), [])
        d["paper"].pop("questions_json", None)
        d["exam"] = dict(exam) if exam else {}
        return d


def record_answer(aid: str, question_id: str, answer, event: dict | None = None) -> dict:
    with connect() as conn:
        att = conn.execute("SELECT * FROM attempts WHERE id=?", (aid,)).fetchone()
        if not att:
            raise KeyError("答题记录不存在")
        if att["status"] != "in_progress":
            raise ValueError("该次考试已交卷")
        answers = jload(att["answers_json"], {})
        answers[question_id] = answer
        logs = jload(att["event_log_json"], [])
        logs.append(dict(event or {}, t=now_iso(), action="answer",
                         question_id=question_id, answer=answer))
        logs = logs[-300:]
        conn.execute("UPDATE attempts SET answers_json=?,event_log_json=?,updated_at=? WHERE id=?",
                     (jdump(answers), jdump(logs), now_iso(), aid))
    return {"ok": True, "answers": answers}


def record_event(aid: str, event: dict) -> dict:
    with connect() as conn:
        att = conn.execute("SELECT * FROM attempts WHERE id=?", (aid,)).fetchone()
        if not att:
            raise KeyError("答题记录不存在")
        logs = jload(att["event_log_json"], [])
        logs.append(dict(event, t=event.get("t") or now_iso()))
        logs = logs[-300:]
        conn.execute("UPDATE attempts SET event_log_json=?,updated_at=? WHERE id=?",
                     (jdump(logs), now_iso(), aid))
    return {"ok": True}


def record_flag(aid: str, question_id: str, flagged: bool) -> dict:
    with connect() as conn:
        att = conn.execute("SELECT * FROM attempts WHERE id=?", (aid,)).fetchone()
        if not att:
            raise KeyError("答题记录不存在")
        flags = set(jload(att["flagged_json"], []))
        if flagged:
            flags.add(question_id)
        else:
            flags.discard(question_id)
        conn.execute("UPDATE attempts SET flagged_json=?,updated_at=? WHERE id=?",
                     (jdump(sorted(flags)), now_iso(), aid))
    return {"ok": True, "flagged": sorted(flags)}


def _update_mastery(conn, kp_id: str, correct: bool, exam_id: str, attempt_id: str,
                    question_id: str, user_answer: str, correct_answer: str) -> None:
    kp = conn.execute("SELECT * FROM knowledge_points WHERE id=?", (kp_id,)).fetchone()
    if not kp:
        return
    ts = now_iso()
    mastery, ease, streak = kp["mastery"], kp["ease"], kp["streak"]
    reps = kp["reps"] + 1
    if correct:
        mastery = min(MASTERED_LEVEL, mastery + 1)
        streak += 1
        interval = 1 if mastery < 3 else max(1, int(round(kp["interval"] if "interval" in kp.keys() else 1)))
        due = (date.today() + timedelta(days=min(180, interval * 2 if mastery >= 4 else 1))).isoformat()
        if mastery >= MASTERED_LEVEL and streak >= 2:
            conn.execute("UPDATE wrong_records SET resolved=1 WHERE exam_id=? AND kp_id=? AND resolved=0",
                         (exam_id, kp_id))
    else:
        mastery = max(0, mastery - (2 if mastery >= 3 else 1))
        ease = max(1.3, round(ease - 0.2, 2))
        streak = 0
        due = (date.today() + timedelta(days=1)).isoformat()
        existing = conn.execute(
            "SELECT id,count FROM wrong_records WHERE exam_id=? AND kp_id=? AND question_id=? AND resolved=0",
            (exam_id, kp_id, question_id)).fetchone()
        if existing:
            conn.execute("UPDATE wrong_records SET count=count+1,user_answer=?,last_wrong_at=?,attempt_id=? WHERE id=?",
                         (user_answer, ts, attempt_id, existing["id"]))
        else:
            conn.execute(
                "INSERT INTO wrong_records(id,exam_id,attempt_id,question_id,kp_id,user_answer,"
                "correct_answer,resolved,count,created_at,last_wrong_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (uid("wrong-"), exam_id, attempt_id, question_id, kp_id, user_answer,
                 correct_answer, 0, 1, ts, ts),
            )
    conn.execute(
        "UPDATE knowledge_points SET mastery=?,ease=?,streak=?,lapses=?,reps=?,due=?,last_result=?"
        " WHERE id=?",
        (mastery, ease, streak, kp["lapses"] + (0 if correct else 1), reps, due,
         "正确" if correct else "错误", kp_id),
    )


def submit_attempt(aid: str) -> dict:
    with connect() as conn:
        att = conn.execute("SELECT * FROM attempts WHERE id=?", (aid,)).fetchone()
        if not att:
            raise KeyError("答题记录不存在")
        if att["status"] == "submitted":
            return get_attempt(aid)["result"]
        paper = conn.execute("SELECT * FROM papers WHERE id=?", (att["paper_id"],)).fetchone()
        exam = conn.execute("SELECT * FROM exams WHERE id=?", (att["exam_id"],)).fetchone()
        questions = jload(paper["questions_json"], [])
        answers = jload(att["answers_json"], {})
        logs = jload(att["event_log_json"], [])
        partial_multi = bool(exam["partial_multi"])

        score, full = 0.0, 0.0
        details = []
        wrong_kps = set()
        for q in questions:
            qscore = float(q.get("score", 2))
            full += qscore
            ua = _normalize_answer(answers.get(q["id"], ""))
            ca = _normalize_answer(q["answer"])
            got = 0.0
            if ua and ua == ca:
                got = qscore
            elif partial_multi and q["qtype"] == "多选" and ua and set(ua).issubset(set(ca)):
                got = round(qscore * len(ua) / max(1, len(ca)), 2)
            correct = got >= qscore
            score += got
            _update_mastery(conn, q["kp_id"], correct, att["exam_id"], aid, q["id"],
                            answers.get(q["id"], ""), q["answer"])
            if not correct:
                wrong_kps.add(q["kp_id"])
            details.append({
                "question_id": q["id"], "code": q.get("code", ""), "kp_id": q["kp_id"],
                "qtype": q["qtype"], "stem": q["stem"], "options": q.get("options", []),
                "user_answer": answers.get(q["id"], ""), "correct_answer": q["answer"],
                "explanation": q.get("explanation", ""), "source": q.get("source", ""),
                "score": qscore, "got": got, "correct": correct,
            })
        ts = now_iso()
        logs.append({"t": ts, "action": "submit"})
        result = {
            "score": round(score, 2), "full_score": full, "pass_score": exam["pass_score"],
            "passed": score >= exam["pass_score"], "correct_count": sum(1 for d in details if d["correct"]),
            "total_count": len(details), "wrong_kps": sorted(wrong_kps),
            "submitted_at": ts, "details": details,
        }
        conn.execute(
            "UPDATE attempts SET status='submitted',submitted_at=?,result_json=?,event_log_json=?,updated_at=?"
            " WHERE id=?", (ts, jdump(result), jdump(logs[-300:]), ts, aid),
        )
    return result


# --------------------------------------------------------------------------- #
# 统计、场景还原与 Issue 导出
# --------------------------------------------------------------------------- #

def mastery_stats(exam_id: str) -> dict:
    with connect() as conn:
        kps = [dict(r) for r in conn.execute(
            "SELECT * FROM knowledge_points WHERE exam_id=? ORDER BY code", (exam_id,))]
        wrongs = [dict(r) for r in conn.execute(
            "SELECT * FROM wrong_records WHERE exam_id=? ORDER BY last_wrong_at DESC", (exam_id,))]
        kp_names = {k["id"]: k["name"] for k in kps}
        for w in wrongs:
            w["kp_name"] = kp_names.get(w["kp_id"], w["kp_id"])
        for k in kps:
            k["unresolved"] = sum(1 for w in wrongs if w["kp_id"] == k["id"] and not w["resolved"])
            k["wrong_count"] = sum(1 for w in wrongs if w["kp_id"] == k["id"])
            k["mastered"] = (k["mastery"] >= MASTERED_LEVEL and k["streak"] >= 2
                             and k["unresolved"] == 0)
        attempts = conn.execute("SELECT count(*) c FROM attempts WHERE exam_id=? AND status='submitted'",
                                (exam_id,)).fetchone()["c"]
        reports = conn.execute("SELECT count(*) c FROM error_reports WHERE exam_id=?", (exam_id,)).fetchone()["c"]
    remaining = [k for k in kps if not k["mastered"]]
    return {
        "exam_id": exam_id,
        "total_points": len(kps),
        "mastered_points": len(kps) - len(remaining),
        "remaining_points": len(remaining),
        "all_mastered": len(kps) > 0 and len(remaining) == 0,
        "avg_mastery": round(sum(k["mastery"] for k in kps) / len(kps), 2) if kps else 0,
        "unresolved_wrongs": sum(1 for w in wrongs if not w["resolved"]),
        "attempts": attempts,
        "reports": reports,
        "knowledge_points": kps,
        "wrong_records": wrongs,
    }


def create_error_report(payload: dict) -> dict:
    ctx = payload.get("context") or {}
    rid = uid("err-")
    ts = now_iso()
    with connect() as conn:
        conn.execute(
            "INSERT INTO error_reports(id,exam_id,attempt_id,question_id,category,description,severity,"
            "status,context_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (rid, payload.get("exam_id", ""), ctx.get("attempt_id", payload.get("attempt_id", "")),
             ctx.get("question_id", payload.get("question_id", "")),
             payload.get("category", "其他"), payload.get("description", ""),
             payload.get("severity", "normal"), "new", jdump(ctx), ts, ts),
        )
    return {"id": rid, "created_at": ts, "status": "new"}


def restore_scene(report_id: str) -> dict:
    """根据上报时冻结的上下文快照，还原考试现场（用于复现与修复）。"""
    with connect() as conn:
        row = conn.execute("SELECT * FROM error_reports WHERE id=?", (report_id,)).fetchone()
        if not row:
            raise KeyError("错误上报不存在")
    report = dict(row)
    ctx = jload(report.pop("context_json", "{}"), {})
    report["context"] = ctx
    paper = ctx.get("paper_snapshot") or {}
    questions = paper.get("questions") or []
    answers = ctx.get("answers") or {}
    qid = ctx.get("question_id") or ""
    current = next((q for q in questions if q["id"] == qid), None)
    scene = {
        "exam_id": report["exam_id"],
        "attempt_id": ctx.get("attempt_id", ""),
        "paper_title": paper.get("title", ctx.get("paper_title", "")),
        "current_question": current,
        "current_index": next((i + 1 for i, q in enumerate(questions) if q["id"] == qid), 0),
        "question_count": len(questions),
        "answers": answers,
        "flagged": ctx.get("flagged") or [],
        "remaining_seconds": ctx.get("remaining_seconds"),
        "elapsed_seconds": ctx.get("elapsed_seconds"),
        "frozen_at": ctx.get("client_ts") or report["created_at"],
        "question_card": ctx.get("dom_snapshot") or {},
        "action_timeline": ctx.get("action_log") or [],
        "console_errors": ctx.get("console_errors") or [],
        "network_errors": ctx.get("network_errors") or [],
        "environment": {
            "url": ctx.get("url", ""), "viewport": ctx.get("viewport", {}),
            "user_agent": ctx.get("user_agent", ""), "locale": ctx.get("locale", ""),
            "timezone": ctx.get("timezone", ""), "state_hash": ctx.get("state_hash", ""),
        },
    }
    return {"report": report, "scene": scene}


def make_replay_attempt(report_id: str) -> dict:
    """把上报快照恢复成一个可继续操作的复现答题会话。"""
    data = restore_scene(report_id)
    scene, report = data["scene"], data["report"]
    ctx = report["context"]
    paper_id = ctx.get("paper_id", "")
    if not paper_id:
        raise ValueError("上报上下文缺少 paper_id，无法启动复现会话")
    att = start_attempt(paper_id, mode="replay", source_report_id=report_id)
    with connect() as conn:
        logs = [{
            "t": scene["frozen_at"], "action": "restored_from_report", "report_id": report_id,
            "remaining_seconds": scene["remaining_seconds"],
            "current_question_id": ctx.get("question_id", ""),
        }]
        conn.execute(
            "UPDATE attempts SET answers_json=?,flagged_json=?,event_log_json=? WHERE id=?",
            (jdump(scene["answers"]), jdump(scene["flagged"]), jdump(logs), att["id"]),
        )
    return {"attempt_id": att["id"], "paper_id": paper_id, "report_id": report_id,
            "restored_answers": len(scene["answers"])}


MAX_ISSUE_URL_LENGTH = 7000  # GitHub 发布页 URL 超长会 414，与 guilinzipai 保持一致


def _issue_body_lines(r: dict, sc: dict, ctx: dict, snapshot_limit: int, keep_actions) -> tuple[list[str], int]:
    """生成 Issue 正文与操作轨迹省略数；snapshot_limit=0 时只保留摘要。"""
    q = sc["current_question"] or {}
    sev = {"normal": "一般", "high": "影响作答", "blocker": "无法继续"}.get(r["severity"], r["severity"])
    actions = ctx.get("action_log") or []
    omitted = max(0, len(actions) - keep_actions) if keep_actions is not None else 0
    lines = [
        "## 问题描述",
        r["description"] or "（未填写，以下为系统自动收集的考试现场）",
        "",
        "| 字段 | 值 |",
        "| --- | --- |",
        "| 上报 ID | `" + r["id"] + "` |",
        "| 问题类型 | " + r["category"] + " |",
        "| 严重程度 | " + sev + " |",
        "| 发生时间 | " + r["created_at"] + " |",
        "| 试卷 | " + (sc["paper_title"] or "-") + " |",
        "| 当前题号 | " + (q.get("code", "-") + "（第 %s/%s 题）" % (sc["current_index"], sc["question_count"])) + " |",
        "| 冻结时剩余 | " + str(sc["remaining_seconds"]) + " 秒 |",
        "| 状态哈希 | `" + sc["environment"].get("state_hash", "") + "` |",
        "",
        "## 复现线索",
        "- 用户当时选择：`" + str((sc["answers"] or {}).get(q.get("id", ""), "未作答")) +
        "`；正确答案：`" + str(q.get("answer", "-")) + "`",
        "- 操作轨迹：" + str(len(actions)) + " 条；控制台错误 " +
        str(len(sc["console_errors"])) + " 条；网络失败 " + str(len(sc["network_errors"])) + " 条",
        "- 视口：" + str(sc["environment"].get("viewport", {})) + "；时区：" +
        str(sc["environment"].get("timezone", "")),
    ]
    if sc["console_errors"]:
        lines += ["", "### 控制台错误", "```", *[str(x.get("message", "")) for x in sc["console_errors"]], "```"]
    if sc["network_errors"]:
        lines += ["", "### 网络失败", "```",
                  *[str(x.get("method", "")) + " " + str(x.get("url", "")) + " " + str(x.get("error", x.get("status", "")))
                    for x in sc["network_errors"]], "```"]
    if omitted > 0:
        lines += ["", "> 预填发布页受 URL 长度限制，操作轨迹仅保留最近 %s 条（共 %s 条）；自动建单会提交完整快照。"
                  % (len(actions) - omitted, len(actions))]
    lines += ["", "<!-- 以下内容由考试精通自动生成，可直接删除 -->", ""]
    if snapshot_limit > 0:
        slim = dict(ctx)
        if keep_actions is not None:
            slim["action_log"] = actions[-keep_actions:] if keep_actions > 0 else []
        snap = json.dumps(slim, ensure_ascii=False, indent=2)[:snapshot_limit]
        lines += ["<details>", "<summary>完整上下文快照（用于还原考试现场）</summary>", "",
                  "```json", snap, "```", "", "</details>", ""]
    lines += ["> 可在本地版「错误上报与还原」中按上报 ID 还原现场、启动复现会话。"]
    return lines, omitted


def _issue_new_url(title: str, body: str) -> str:
    return ("https://github.com/" + ISSUE_REPO + "/issues/new?title=" + quote(title) +
            "&body=" + quote(body) + "&labels=bug")


def build_issue(report_id: str, max_url_length: int = MAX_ISSUE_URL_LENGTH) -> dict:
    """把错误上报及冻结的场景快照转换成 GitHub Issue（完整正文 + 超长自动降级的预填 URL）。"""
    data = restore_scene(report_id)
    r, sc = data["report"], data["scene"]
    title = "[%s] %s" % (r["category"], (r["description"] or "考试现场问题").splitlines()[0][:80])
    full_lines, _ = _issue_body_lines(r, sc, r["context"], 28000, None)
    body = "\n".join(full_lines)
    # 逐级压缩预填 URL，避免 GitHub 414；自动建单走 POST 不受此限制
    plans = [(28000, None), (12000, 30), (6000, 10), (0, 0)]
    chosen = None
    for snapshot_limit, keep_actions in plans:
        lines, omitted = _issue_body_lines(r, sc, r["context"], snapshot_limit, keep_actions)
        url = _issue_new_url(title, "\n".join(lines))
        chosen = {"url": url, "truncated": omitted > 0 or snapshot_limit < 28000, "omitted_actions": omitted}
        if len(url) <= max_url_length:
            break
    return {"title": title, "body": body, "url": chosen["url"], "truncated": chosen["truncated"],
            "omitted_actions": chosen["omitted_actions"], "labels": ["bug"], "report_id": report_id}


def load_issue_token() -> str:
    """读取本地 GitHub Issue token：环境变量 > .env.local > data/github_issue_token.txt。绝不入库、不回传前端。"""
    env = (os.environ.get("GITHUB_ISSUE_TOKEN") or "").strip()
    if env:
        return env
    for path in (BASE / ".env.local", DATA_DIR / "github_issue_token.txt"):
        if not path.is_file():
            continue
        try:
            for line in path.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith("GITHUB_ISSUE_TOKEN="):
                    val = line.split("=", 1)[1].strip().strip('"').strip("'")
                    if val:
                        return val
                elif path.name != ".env.local":
                    return line.strip('"').strip("'")
        except OSError:
            continue
    return ""


def submit_issue(report_id: str, token: str) -> dict:
    """用本地 token 直接调 GitHub API 创建 Issue；失败或无 token 时返回预填发布页降级信息。"""
    draft = build_issue(report_id)
    result = {k: draft[k] for k in ("title", "body", "url", "truncated", "omitted_actions", "labels", "report_id")}
    token = (token or "").strip()
    if not token:
        return {**result, "mode": "prefill", "reason": "未配置本地 GITHUB_ISSUE_TOKEN"}
    req = urllib.request.Request(
        "https://api.github.com/repos/" + ISSUE_REPO + "/issues",
        data=json.dumps({"title": draft["title"], "body": draft["body"], "labels": ["bug"]}).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "exam-master-local",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        html_url = data.get("html_url") if isinstance(data, dict) else None
        if not isinstance(html_url, str) or not html_url:
            raise ValueError("GitHub 未返回 Issue 地址")
        number = data.get("number") if isinstance(data.get("number"), int) else None
    except urllib.error.HTTPError as e:
        reason = "GitHub API 返回 " + str(e.code)
        try:
            err = json.loads(e.read().decode("utf-8"))
            if isinstance(err, dict) and err.get("message"):
                reason += "：" + str(err["message"])
        except (ValueError, OSError):
            pass
        return {**result, "mode": "prefill", "reason": reason}
    except (urllib.error.URLError, TimeoutError, ValueError, OSError) as e:
        return {**result, "mode": "prefill", "reason": "自动建单失败：" + str(e)}
    with connect() as conn:
        conn.execute("UPDATE error_reports SET issue_url=?,updated_at=? WHERE id=?",
                     (html_url, now_iso(), report_id))
    return {**result, "mode": "created", "html_url": html_url, "number": number, "reason": ""}


def export_data() -> dict:
    """导出本地数据库全部业务数据，便于备份或随 issue 分享（不含任何密钥）。"""
    tables = ["exams", "syllabi", "knowledge_points", "questions", "papers",
              "attempts", "wrong_records", "error_reports"]
    out = {"version": 1, "exported_at": now_iso()}
    with connect() as conn:
        for t in tables:
            out[t] = [dict(r) for r in conn.execute("SELECT * FROM " + t)]
    return out
