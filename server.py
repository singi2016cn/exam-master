#!/usr/bin/env python3
"""考试精通 · 本地 Web 服务（Python 标准库，无第三方依赖）。"""
from __future__ import annotations

import json
import mimetypes
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import engine
from db import connect, jdump, jload, load_llm_config, now_iso, save_llm_config, uid

BASE = Path(__file__).resolve().parent
STATIC = BASE / "static"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    def _send(self, status: int, data, ctype: str = "application/json; charset=utf-8"):
        body = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _body(self) -> dict:
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        try:
            obj = json.loads(raw.decode("utf-8"))
            return obj if isinstance(obj, dict) else {"_raw": obj}
        except ValueError:
            return {"_text": raw.decode("utf-8", errors="replace")}

    def _route(self, method: str):
        u = urlparse(self.path)
        path = u.path
        qs = parse_qs(u.query)
        body = self._body() if method in ("POST", "PUT", "PATCH") else {}

        # 静态资源
        if method == "GET" and (path == "/" or path.startswith("/static/")):
            rel = "index.html" if path == "/" else path[len("/static/"):]
            fp = (STATIC / rel).resolve()
            if STATIC.resolve() not in fp.parents and fp != STATIC.resolve() / "index.html":
                return self._send(403, {"error": "禁止访问"})
            if not fp.is_file():
                return self._send(404, {"error": "文件不存在"})
            ctype = mimetypes.guess_type(str(fp))[0] or "application/octet-stream"
            return self._send(200, fp.read_bytes(), ctype + "; charset=utf-8" if ctype.startswith("text") or "javascript" in ctype else ctype)

        # ---------- 概览与考试 ----------
        if method == "GET" and path == "/api/bootstrap":
            with connect() as conn:
                exams = [dict(r) for r in conn.execute("SELECT * FROM exams ORDER BY created_at")]
                for e in exams:
                    e["question_count"] = conn.execute(
                        "SELECT count(*) c FROM questions WHERE exam_id=?", (e["id"],)).fetchone()["c"]
                    e["kp_count"] = conn.execute(
                        "SELECT count(*) c FROM knowledge_points WHERE exam_id=?", (e["id"],)).fetchone()["c"]
                    e["paper_count"] = conn.execute(
                        "SELECT count(*) c FROM papers WHERE exam_id=?", (e["id"],)).fetchone()["c"]
                reports = conn.execute(
                    "SELECT count(*) c FROM error_reports WHERE status='new'").fetchone()["c"]
            cfg = load_llm_config()
            return self._send(200, {"exams": exams, "new_reports": reports,
                                    "llm_ready": bool(cfg["base_url"] and cfg["api_key"] and cfg["model"])})

        if method == "GET" and path == "/api/exams":
            return self._route("GET", "/api/bootstrap")

        if method == "POST" and path == "/api/exams":
            name = str(body.get("name", "")).strip()
            if not name:
                return self._send(400, {"error": "考试名称不能为空"})
            eid = uid("exam-")
            ts = now_iso()
            with connect() as conn:
                conn.execute(
                    "INSERT INTO exams(id,name,subject,description,duration_min,pass_score,partial_multi,"
                    "source_urls,source_notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (eid, name, str(body.get("subject", name)).strip(),
                     str(body.get("description", "")).strip(),
                     max(1, min(300, int(body.get("duration_min", 60)))),
                     max(1, min(100, float(body.get("pass_score", 60)))),
                     1 if body.get("partial_multi") else 0,
                     jdump(body.get("source_urls") or []),
                     str(body.get("source_notes", "")).strip(), ts, ts),
                )
            return self._send(201, {"id": eid, "name": name, "created_at": ts})

        m = re.match(r"^/api/exams/([^/]+)/?$", path)
        if method == "GET" and m:
            eid = m.group(1)
            with connect() as conn:
                exam = conn.execute("SELECT * FROM exams WHERE id=?", (eid,)).fetchone()
                if not exam:
                    return self._send(404, {"error": "考试不存在"})
                d = dict(exam)
                d["syllabi"] = [dict(r) for r in conn.execute(
                    "SELECT * FROM syllabi WHERE exam_id=? ORDER BY created_at DESC", (eid,))]
                d["papers"] = [dict(r) for r in conn.execute(
                    "SELECT id,title,kind,total_score,duration_min,questions_json,focus_kps_json,created_at"
                    " FROM papers WHERE exam_id=? ORDER BY created_at DESC", (eid,))]
                for p in d["papers"]:
                    p["question_count"] = len(jload(p.pop("questions_json", "[]"), []))
                    p["focus_kps"] = jload(p.pop("focus_kps_json", "[]"), [])
                d["attempts"] = [dict(r) for r in conn.execute(
                    "SELECT id,paper_id,status,started_at,submitted_at,result_json,mode,source_report_id"
                    " FROM attempts WHERE exam_id=? ORDER BY started_at DESC LIMIT 20", (eid,))]
                for a in d["attempts"]:
                    res = jload(a.pop("result_json", "{}"), {})
                    a["score"] = res.get("score")
                    a["passed"] = res.get("passed")
            return self._send(200, d)

        if method == "DELETE" and m:
            eid = m.group(1)
            with connect() as conn:
                conn.execute("DELETE FROM exams WHERE id=?", (eid,))
            return self._send(200, {"ok": True})

        # ---------- 大纲搜索与生成 ----------
        if method == "POST" and path == "/api/syllabus/search":
            try:
                return self._send(200, engine.search_syllabus(
                    str(body.get("query", "")), body.get("urls") or []))
            except Exception as e:  # noqa: BLE001
                return self._send(400, {"error": str(e)})

        if method == "POST" and path == "/api/syllabus/generate":
            try:
                return self._send(200, engine.generate_syllabus(
                    str(body.get("exam_id", "")), str(body.get("source_text", "")),
                    bool(body.get("use_ai", True))))
            except KeyError as e:
                return self._send(404, {"error": str(e)})
            except Exception as e:  # noqa: BLE001
                return self._send(400, {"error": str(e)})

        # ---------- 题目导入 / 生成 ----------
        m = re.match(r"^/api/exams/([^/]+)/questions/(import|generate)$", path)
        if method == "POST" and m:
            eid, action = m.group(1), m.group(2)
            try:
                if action == "import":
                    return self._send(200, self._import_questions(eid, body))
                return self._send(200, self._ai_generate_questions(eid, body))
            except ValueError as e:
                return self._send(400, {"error": str(e)})
            except KeyError as e:
                return self._send(404, {"error": str(e)})
            except Exception as e:  # noqa: BLE001
                return self._send(400, {"error": str(e)})

        # ---------- 组卷 ----------
        m = re.match(r"^/api/exams/([^/]+)/papers/generate$", path)
        if method == "POST" and m:
            try:
                return self._send(201, engine.generate_paper(m.group(1), body))
            except (KeyError, ValueError) as e:
                return self._send(400, {"error": str(e)})

        m = re.match(r"^/api/papers/([^/]+)/?$", path)
        if method == "GET" and m:
            with connect() as conn:
                p = conn.execute("SELECT * FROM papers WHERE id=?", (m.group(1),)).fetchone()
                if not p:
                    return self._send(404, {"error": "试卷不存在"})
                d = dict(p)
                d["questions"] = jload(d.pop("questions_json", "[]"), [])
                d["focus_kps"] = jload(d.pop("focus_kps_json", "[]"), [])
            return self._send(200, d)

        # ---------- 答题 ----------
        m = re.match(r"^/api/papers/([^/]+)/attempts$", path)
        if method == "POST" and m:
            try:
                return self._send(201, engine.start_attempt(
                    m.group(1), str(body.get("mode", "exam")), str(body.get("source_report_id", ""))))
            except KeyError as e:
                return self._send(404, {"error": str(e)})

        m = re.match(r"^/api/attempts/([^/]+)/?$", path)
        if method == "GET" and m:
            try:
                return self._send(200, engine.get_attempt(m.group(1)))
            except KeyError as e:
                return self._send(404, {"error": str(e)})

        for suffix, fn in [
            ("answer", lambda aid, b: engine.record_answer(aid, b.get("question_id", ""),
                                                           b.get("answer", ""), b.get("event"))),
            ("event", lambda aid, b: engine.record_event(aid, b.get("event") or {})),
            ("flag", lambda aid, b: engine.record_flag(aid, b.get("question_id", ""),
                                                       bool(b.get("flagged", True)))),
            ("submit", lambda aid, b: engine.submit_attempt(aid)),
        ]:
            mp = re.match(r"^/api/attempts/([^/]+)/" + suffix + r"$", path)
            if method == "POST" and mp:
                try:
                    return self._send(200, fn(mp.group(1), body))
                except (KeyError, ValueError) as e:
                    return self._send(400, {"error": str(e)})

        # ---------- 掌握度与错题 ----------
        m = re.match(r"^/api/exams/([^/]+)/mastery$", path)
        if method == "GET" and m:
            return self._send(200, engine.mastery_stats(m.group(1)))

        # ---------- 错误上报与场景还原 ----------
        if method == "POST" and path == "/api/error-reports":
            try:
                return self._send(201, engine.create_error_report(body))
            except Exception as e:  # noqa: BLE001
                return self._send(400, {"error": str(e)})

        if method == "GET" and path == "/api/error-reports":
            eid = (qs.get("exam_id") or [None])[0]
            status = (qs.get("status") or [None])[0]
            with connect() as conn:
                sql = "SELECT * FROM error_reports WHERE 1=1"
                args = []
                if eid:
                    sql += " AND exam_id=?"
                    args.append(eid)
                if status:
                    sql += " AND status=?"
                    args.append(status)
                sql += " ORDER BY created_at DESC LIMIT 100"
                rows = [dict(r) for r in conn.execute(sql, args)]
                for r in rows:
                    ctx = jload(r.pop("context_json", "{}"), {})
                    r["summary"] = {
                        "paper_title": (ctx.get("paper_snapshot") or {}).get("title", ""),
                        "question_code": (ctx.get("current_question") or {}).get("code", ""),
                        "remaining_seconds": ctx.get("remaining_seconds"),
                        "console_errors": len(ctx.get("console_errors") or []),
                        "network_errors": len(ctx.get("network_errors") or []),
                        "actions": len(ctx.get("action_log") or []),
                    }
            return self._send(200, {"reports": rows})

        m = re.match(r"^/api/error-reports/([^/]+)(/replay|/status)?$", path)
        if m:
            rid, sub = m.group(1), m.group(2)
            if method == "GET" and not sub:
                try:
                    return self._send(200, engine.restore_scene(rid))
                except KeyError as e:
                    return self._send(404, {"error": str(e)})
            if method == "POST" and sub == "/replay":
                try:
                    return self._send(201, engine.make_replay_attempt(rid))
                except (KeyError, ValueError) as e:
                    return self._send(400, {"error": str(e)})
            if method == "POST" and sub == "/status":
                with connect() as conn:
                    conn.execute("UPDATE error_reports SET status=?,updated_at=? WHERE id=?",
                                 (str(body.get("status", "fixed")), now_iso(), rid))
                return self._send(200, {"ok": True})

        # ---------- 设置 ----------
        if method == "GET" and path == "/api/settings":
            cfg = load_llm_config()
            return self._send(200, {
                "llm_ready": bool(cfg["base_url"] and cfg["api_key"] and cfg["model"]),
                "base_url": cfg["base_url"], "model": cfg["model"], "has_key": bool(cfg["api_key"]),
            })
        if method == "POST" and path == "/api/settings":
            cfg = load_llm_config()
            for k in ("base_url", "api_key", "model"):
                if k in body:
                    cfg[k] = str(body[k] or "").strip()
            save_llm_config(cfg)
            return self._send(200, {"llm_ready": bool(cfg["base_url"] and cfg["api_key"] and cfg["model"])})

        return self._send(404, {"error": "接口不存在: " + method + " " + path})

    def _import_questions(self, eid: str, body: dict) -> dict:
        with connect() as conn:
            exam = conn.execute("SELECT * FROM exams WHERE id=?", (eid,)).fetchone()
            if not exam:
                raise KeyError("考试不存在")
        raw = body.get("text") or ""
        items = body.get("questions")
        if items is None and isinstance(raw, str) and raw.strip().startswith("["):
            items = json.loads(raw)
        if items is None:
            items = self._parse_md_questions(raw)
        if not items:
            raise ValueError("未解析到题目。支持 JSON 数组或「题干 / A. / B. / 答案：/ 解析：」文本格式")
        ts, added = now_iso(), 0
        with connect() as conn:
            for i, item in enumerate(items):
                stem = str(item.get("stem", "")).strip()
                ans = str(item.get("answer", "")).strip().upper()
                if not stem or not ans:
                    continue
                opts = item.get("options") or []
                if isinstance(opts, dict):
                    opts = [{"key": k, "text": v} for k, v in opts.items()]
                opts = [{"key": str(o.get("key", chr(65 + j))), "text": str(o.get("text", ""))}
                        for j, o in enumerate(opts)]
                kp_name = str(item.get("kp_name") or item.get("module") or "导入考点").strip()
                kp = conn.execute("SELECT id FROM knowledge_points WHERE exam_id=? AND name=?",
                                  (eid, kp_name)).fetchone()
                if kp:
                    kid = kp["id"]
                else:
                    row = conn.execute("SELECT count(*) c FROM knowledge_points WHERE exam_id=?",
                                       (eid,)).fetchone()
                    kid = "%s-K%03d" % (eid, row["c"] + 1)
                    conn.execute(
                        "INSERT INTO knowledge_points(id,exam_id,code,name,module,weight,difficulty,level,"
                        "mastery,ease,streak,lapses,reps,due,last_result,created_at)"
                        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (kid, eid, kid.split("-")[-1], kp_name, kp_name, 3, 2, "掌握", 0, 2.5, 0, 0, 0, "", "", ts))
                qtype = str(item.get("qtype") or ("多选" if len(ans) > 1 else "单选")).strip()
                conn.execute(
                    "INSERT INTO questions(id,exam_id,code,kp_id,qtype,difficulty,stem,options_json,"
                    "answer,explanation,source,score,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (uid("q-"), eid, "IMP-%03d" % (i + 1), kid, qtype,
                     int(item.get("difficulty", 2)), stem, jdump(opts), ans,
                     str(item.get("explanation", "")), str(item.get("source", "用户导入")),
                     2 if qtype in ("单选", "多选") else 1, ts),
                )
                added += 1
        return {"imported": added}

    @staticmethod
    def _parse_md_questions(text: str) -> list[dict]:
        items, cur = [], None
        for line in (text or "").splitlines():
            s = line.strip()
            if not s:
                continue
            om = re.match(r"^([A-D])[.、)]\s*(.+)$", s)
            if om and cur is not None:
                cur["options"].append({"key": om.group(1), "text": om.group(2).strip()})
            elif s.startswith("答案"):
                if cur is not None:
                    am = re.search(r"[：:]\s*([A-D]+)", s)
                    if am:
                        cur["answer"] = am.group(1)
            elif s.startswith("解析"):
                if cur is not None:
                    cur["explanation"] = s.split("：", 1)[-1].strip()
            elif s.startswith("考点") or s.startswith("知识点"):
                if cur is not None:
                    cur["kp_name"] = s.split("：", 1)[-1].strip()
            elif cur is not None and not cur["stem"] and not s.startswith("###"):
                cur["stem"] = s
            elif s.startswith(("### ", "---", "# ")):
                if cur and cur.get("stem") and cur.get("answer"):
                    items.append(cur)
                cur = {"stem": "", "options": [], "answer": "", "explanation": "",
                       "kp_name": s.lstrip("#- ").strip() or "导入考点"}
        if cur and cur.get("stem") and cur.get("answer"):
            items.append(cur)
        return items

    def _ai_generate_questions(self, eid: str, body: dict) -> dict:
        cfg = load_llm_config()
        if not (cfg["base_url"] and cfg["api_key"] and cfg["model"]):
            raise ValueError("未配置 LLM 接口；请在「设置」中填写 OpenAI 兼容地址、密钥与模型名，或使用题目导入")
        with connect() as conn:
            exam = conn.execute("SELECT * FROM exams WHERE id=?", (eid,)).fetchone()
            if not exam:
                raise KeyError("考试不存在")
            kp = conn.execute("SELECT * FROM knowledge_points WHERE id=?", (body.get("kp_id"),)).fetchone()
            kp_name = kp["name"] if kp else str(body.get("topic") or exam["subject"])
            syl = conn.execute("SELECT content FROM syllabi WHERE exam_id=? ORDER BY created_at DESC LIMIT 1",
                               (eid,)).fetchone()
        count = max(1, min(10, int(body.get("count", 3))))
        qtype = str(body.get("qtype", "单选"))
        prompt = (
            '你是命题专家。围绕考点「%s」出 %d 道%s题，严格输出 JSON 数组，每项：'
            '{"stem":"题干","options":[{"key":"A","text":"..."},...],"answer":"A",'
            '"explanation":"逐项解析","difficulty":2,"kp_name":"%s"}。只输出 JSON。\n考纲参考：\n%s'
            % (kp_name, count, qtype, kp_name, (syl["content"] if syl else "")[:5000])
        )
        raw = engine._call_llm([{"role": "user", "content": prompt}])
        items = engine._extract_json(raw)
        if isinstance(items, dict):
            items = items.get("questions") or [items]
        return self._import_questions(eid, {"questions": items})

    def do_GET(self):
        try:
            self._route("GET")
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": str(e)})

    def do_POST(self):
        try:
            self._route("POST")
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": str(e)})

    def do_PUT(self):
        try:
            self._route("PUT")
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": str(e)})

    def do_DELETE(self):
        try:
            self._route("DELETE")
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": str(e)})


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print("ExamMaster running at http://127.0.0.1:%d" % PORT, flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
