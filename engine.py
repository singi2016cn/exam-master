"""核心引擎：大纲搜索/生成、智能组卷、判分与掌握度演进、错题专项、场景还原。"""
from __future__ import annotations

import html
import json
import random
import re
import subprocess
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta
from pathlib import Path

from db import connect, get_setting, jdump, jload, load_llm_config, now_iso, save_llm_config, uid

WORKSPACE = Path("/Users/singi/WorkBuddy/spaces/2026_12_27_11-36-09")
LOCAL_SYLLABUS = WORKSPACE / "study" / "初级会计" / "sources" / "考纲与考试规则" / "2026年度考试大纲_文字版.txt"
LOCAL_RULES = WORKSPACE / "study" / "初级会计" / "sources" / "考纲与考试规则" / "2026年初级会计考试规则与题型分值.md"
LOCAL_BOOKS = [
    WORKSPACE / "study" / "初级会计" / "sources" / "自编教材" / "《初级会计实务》自编教材（2026版）.md",
    WORKSPACE / "study" / "初级会计" / "sources" / "自编教材" / "《经济法基础》自编教材（2026版）.md",
]

SOURCE_REGISTRY = [
    {
        "title": "2026年度初级会计专业技术资格考试大纲（财政部会计财务评价中心）",
        "url": "https://kjs.mof.gov.cn/gongzuodongtai/202512/P020251225378678530611.pdf",
        "keywords": ["初级会计", "会计实务", "经济法", "会计"],
    },
]

QTYPES = ("单选", "多选", "判断")
MASTERED_LEVEL = 5  # 掌握度 5 且连续答对 2 次且无未解决错题 = 完全掌握


# --------------------------------------------------------------------------- #
# 大纲自动搜索 / 生成
# --------------------------------------------------------------------------- #

def _strip_html(s: str) -> str:
    s = re.sub(r"(?is)<(script|style).*?</\1>", " ", s)
    s = html.unescape(re.sub(r"(?s)<[^>]+>", " ", s))
    return re.sub(r"[ \t\r\f\v]+", " ", re.sub(r"\n{3,}", "\n\n", s)).strip()


def _fetch_url(url: str, timeout: int = 8) -> tuple[str, str]:
    if not re.match(r"^https?://", url or ""):
        return "", "仅支持 http(s) 链接"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 ExamMaster/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(2_000_000)
            ctype = resp.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        return "", f"HTTP {e.code}"
    except Exception as e:  # noqa: BLE001
        return "", f"网络请求失败：{type(e).__name__}"
    if url.lower().endswith(".pdf") or "pdf" in ctype.lower():
        pdftotext = "/opt/homebrew/bin/pdftotext"
        if not Path(pdftotext).exists():
            return "", "PDF 需要 pdftotext 支持，当前环境不可用"
        tmp = Path("/tmp") / ("syl_" + uid() + ".pdf")
        tmp.write_bytes(raw)
        try:
            out = subprocess.run([pdftotext, "-layout", str(tmp), "-"], capture_output=True,
                                 text=True, timeout=20, check=False)
            return out.stdout.strip(), "" if out.returncode == 0 else "PDF 解析失败"
        finally:
            tmp.unlink(missing_ok=True)
    charset = "utf-8"
    m = re.search(r"charset=([\w-]+)", ctype, re.I)
    if m:
        charset = m.group(1)
    try:
        return _strip_html(raw.decode(charset, errors="replace")), ""
    except LookupError:
        return _strip_html(raw.decode("utf-8", errors="replace")), ""


def search_syllabus(query: str, urls: list[str] | None = None) -> dict:
    """按关键词与链接自动搜集考纲资料，返回可用正文与来源清单。"""
    query = (query or "").strip()
    urls = [u.strip() for u in (urls or []) if isinstance(u, str) and u.strip()]
    sources, texts = [], []

    for url in urls:
        text, err = _fetch_url(url)
        sources.append({"title": url, "url": url, "kind": "用户链接", "chars": len(text),
                        "status": "ok" if text else "failed", "error": err,
                        "excerpt": text[:600]})
        if text:
            texts.append(text)

    is_accounting = any(k in query for k in ("会计", "初级", "增值税", "经济法", "会计实务"))
    if is_accounting and LOCAL_SYLLABUS.exists():
        text = LOCAL_SYLLABUS.read_text(encoding="utf-8", errors="replace")
        sources.append({"title": "本地资料库 · 2026 年度初级会计考试大纲（文字版）",
                        "url": "local://2026-cj-syllabus.txt", "kind": "资料库",
                        "chars": len(text), "status": "ok", "error": "", "excerpt": text[:600]})
        texts.append(text)
        if LOCAL_RULES.exists():
            r = LOCAL_RULES.read_text(encoding="utf-8", errors="replace")
            sources.append({"title": "本地资料库 · 2026 考试规则与题型分值",
                            "url": "local://2026-rules.md", "kind": "资料库",
                            "chars": len(r), "status": "ok", "error": "", "excerpt": r[:600]})
            texts.append(r[:6000])

    if is_accounting:
        reg = SOURCE_REGISTRY[0]
        if reg["url"] not in urls:
            text, err = _fetch_url(reg["url"], timeout=6)
            sources.append({"title": reg["title"], "url": reg["url"], "kind": "官方来源",
                            "chars": len(text), "status": "ok" if text else "failed", "error": err,
                            "excerpt": text[:600]})
            if text:
                texts.append(text)

    return {"query": query, "sources": sources, "text": "\n\n".join(texts)[:40000],
            "ok_count": sum(1 for s in sources if s["status"] == "ok")}


def _call_llm(messages: list[dict], max_tokens: int = 2400) -> str:
    cfg = load_llm_config()
    if not (cfg["base_url"] and cfg["api_key"] and cfg["model"]):
        raise RuntimeError("未配置 LLM 接口")
    payload = json.dumps({
        "model": cfg["model"], "messages": messages, "temperature": 0.3,
        "max_tokens": max_tokens,
    }).encode("utf-8")
    req = urllib.request.Request(
        cfg["base_url"] + "/chat/completions", data=payload,
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + cfg["api_key"]},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data["choices"][0]["message"]["content"]


def _extract_json(text: str):
    m = re.search(r"```(?:json)?\s*([\s\S]*?)```", text)
    body = m.group(1) if m else text
    start = body.find("{")
    if start < 0:
        start = body.find("[")
    if start < 0:
        raise ValueError("模型返回中未找到 JSON")
    decoder = json.JSONDecoder()
    return decoder.raw_decode(body[start:])[0]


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


def generate_syllabus(exam_id: str, source_text: str = "", use_ai: bool = True) -> dict:
    with connect() as conn:
        exam = conn.execute("SELECT * FROM exams WHERE id=?", (exam_id,)).fetchone()
        if not exam:
            raise KeyError("考试不存在")
    exam_name = exam["name"]
    by = "local"
    data = None
    if use_ai and source_text and load_llm_config()["api_key"]:
        try:
            prompt = (
                "你是考试命题专家。根据以下资料，输出严格 JSON："
                '{"title":"大纲标题","modules":[{"name":"章节名","level":"掌握|熟悉|了解",'
                '"points":[{"name":"具体考点","level":"掌握|熟悉|了解","weight":1-5}]}]}。'
                "只输出 JSON，覆盖资料中的核心考点，不超过 12 个模块、40 个考点。\n\n资料：\n"
                + source_text[:18000]
            )
            raw = _call_llm([{"role": "user", "content": prompt}])
            parsed = _extract_json(raw)
            if isinstance(parsed, dict) and isinstance(parsed.get("modules"), list) and parsed["modules"]:
                data = {"title": parsed.get("title") or exam_name + " · AI 生成考试大纲",
                        "modules": parsed["modules"], "generated_by": "ai"}
                by = "ai"
        except Exception:  # noqa: BLE001 — 失败时透明降级为本地规则引擎
            data = None
    if data is None:
        data = _local_syllabus_from_text(source_text or "", exam_name)

    ts = now_iso()
    sid = uid("syl-")
    md = ["# " + data["title"], "", "> 生成方式：" + ("AI 模型生成" if by == "ai" else "本地规则引擎（离线）"), ""]
    for m in data["modules"]:
        md.append("## " + m["name"] + "【" + m.get("level", "掌握") + "】")
        for p in m.get("points", []):
            md.append("- [" + p.get("level", "掌握") + "] " + p["name"])
        md.append("")

    with connect() as conn:
        conn.execute(
            "INSERT INTO syllabi(id,exam_id,title,source,content,modules_json,generated_by,created_at)"
            " VALUES(?,?,?,?,?,?,?,?)",
            (sid, exam_id, data["title"], "自动搜索/资料导入", "\n".join(md),
             jdump(data["modules"]), by, ts),
        )
        # 同步考点表：已存在同名考点则不重置掌握度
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
            "modules": data["modules"], "generated_by": by, "new_points": created}


# --------------------------------------------------------------------------- #
# 智能组卷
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
        raise ValueError("题库为空，请先导入题目或生成试题")

    def priority(q):
        k = kps.get(q["kp_id"], {})
        return (
            -20 * unresolved.get(q["kp_id"], 0)
            - 10 * wrong_counts.get(q["kp_id"], 0)
            - (MASTERED_LEVEL - k.get("mastery", 0)) * 3
            + k.get("reps", 0) * 0.2
        )

    rng = random.Random(seed)
    # 分层抽样：先按考点均衡，再按题型补齐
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
        # 该考点在此次考试中不再有未解决错题且达到掌握标准 → 消解错题记录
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
# 统计与场景还原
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
    # 重建答题现场视图：计时冻结在上报瞬间，选项与选中态与当时一致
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
