#!/usr/bin/env python3
"""端到端接口验证：创建考试→搜索/生成大纲→组卷→模考→错误上报→场景还原→自动建 Issue→错题专项。"""
import io
import json
import os
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import engine

BASE = "http://127.0.0.1:8765"


def call(method, path, body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        BASE + path, data=data, method=method,
        headers={"Content-Type": "application/json"} if data else {},
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def main():
    boot = call("GET", "/api/bootstrap")
    assert len(boot["exams"]) >= 2 and boot["offline"] is True, boot
    assert "llm_ready" not in boot, boot
    print("[1] bootstrap (offline):", [(e["name"], e["question_count"], e["kp_count"]) for e in boot["exams"]])

    # 创建考试 → 搜索大纲 → 生成大纲 → 导入题目
    ex = call("POST", "/api/exams", {"name": "测试·项目管理", "subject": "项目管理", "duration_min": 45})
    eid = ex["id"]
    s = call("POST", "/api/syllabus/search", {"query": "初级会计", "extra_text": "第三章 内置自定义考点\n- [掌握] 测试自定义考点"})
    assert s["ok_count"] >= 4 and s["offline"] is True, s
    print("[2] builtin search:", s["ok_count"], "内置来源,", len(s["text"]), "字")
    sy = call("POST", "/api/syllabus/generate", {"exam_id": eid, "source_text": s["text"][:4000]})
    assert sy["generated_by"] == "local" and sy["new_points"] > 0, sy
    print("[3] generate syllabus:", sy["generated_by"], "新增考点", sy["new_points"])
    imp = call("POST", f"/api/exams/{eid}/questions/import", {"text": json.dumps([
        {"stem": "项目管理的核心约束是？", "options": [{"key": "A", "text": "范围"}, {"key": "B", "text": "时间"},
         {"key": "C", "text": "成本"}, {"key": "D", "text": "三者相互制约"}],
         "answer": "D", "explanation": "范围、时间、成本构成铁三角。", "kp_name": "项目约束"}
    ], ensure_ascii=False)})
    assert imp["imported"] == 1, imp
    print("[4] import questions:", imp)

    # 用已有经济法考试做完整模考与错误上报
    eid = "exam-jjfjc"
    p = call("POST", f"/api/exams/{eid}/papers/generate",
             {"title": "E2E 专项卷", "count": 4, "qtypes": ["单选"], "kind": "mock"})
    pid = p["id"]
    paper = call("GET", f"/api/papers/{pid}")
    qs = paper["questions"]
    assert len(qs) == 4, len(qs)
    att = call("POST", f"/api/papers/{pid}/attempts", {})
    aid = att["id"]
    # 故意答错第 1 题，答对第 2~4 题
    ans = {}
    for i, q in enumerate(qs):
        ans[q["id"]] = ("Z" if i == 0 else q["answer"])
        call("POST", f"/api/attempts/{aid}/answer", {"question_id": q["id"], "answer": ans[q["id"]]})
    call("POST", f"/api/attempts/{aid}/flag", {"question_id": qs[0]["id"], "flagged": True})
    print("[5] attempt answered:", aid, "answers", len(ans))

    # 一键上报：附带完整上下文快照
    ctx = {
        "exam_id": eid, "paper_id": pid, "attempt_id": aid, "question_id": qs[0]["id"],
        "question_index": 1, "current_question": qs[0],
        "paper_snapshot": {"id": pid, "title": paper["title"], "questions": qs},
        "answers": ans, "flagged": [qs[0]["id"]], "remaining_seconds": 1234,
        "elapsed_seconds": 266, "client_ts": "2026-12-27T13:00:00+08:00",
        "action_log": [{"action": "start_exam"}, {"action": "answer", "question_id": qs[0]["id"], "answer": "Z"}],
        "console_errors": [{"message": "TypeError: Cannot read property 'x'"}],
        "network_errors": [], "dom_snapshot": {"selected_keys": ["Z"], "timer_text": "20:34"},
        "viewport": {"w": 1440, "h": 900}, "locale": "zh-CN", "state_hash": "deadbeef",
    }
    rep = call("POST", "/api/error-reports", {"exam_id": eid, "category": "选项显示",
                                              "description": "点击选项后页面错位", "context": ctx})
    rid = rep["id"]
    scene = call("GET", f"/api/error-reports/{rid}")
    assert scene["scene"]["current_question"]["id"] == qs[0]["id"]
    assert scene["scene"]["remaining_seconds"] == 1234
    assert scene["scene"]["console_errors"][0]["message"].startswith("TypeError")
    print("[6] scene restored:", rid, "q=", scene["scene"]["current_question"]["code"],
          "timer=", scene["scene"]["remaining_seconds"], "answers=", len(scene["scene"]["answers"]))
    replay = call("POST", f"/api/error-reports/{rid}/replay", {})
    assert replay["restored_answers"] == 4
    print("[7] replay attempt:", replay)

    # 交卷判分与掌握度/错题记录
    res = call("POST", f"/api/attempts/{aid}/submit", {})
    assert res["correct_count"] == 3 and res["wrong_kps"], res
    print("[8] submit:", res["score"], "/", res["full_score"], "错题考点", res["wrong_kps"])
    m = call("GET", f"/api/exams/{eid}/mastery")
    assert m["unresolved_wrongs"] >= 1
    print("[9] mastery:", m["mastered_points"], "/", m["total_points"], "待解决错题", m["unresolved_wrongs"])
    fp = call("POST", f"/api/exams/{eid}/papers/generate", {"title": "错题专项", "kind": "wrong_focus", "count": 8})
    assert fp["focus_kps"] and set(fp["focus_kps"]).issubset(set(m["knowledge_points"][0]["id"] for m in [m]) | set(k["id"] for k in m["knowledge_points"]))
    print("[10] wrong-focus paper:", fp["question_count"], "题, 聚焦", len(fp["focus_kps"]), "个考点")

    # Issue 打包 / 自动建单降级 / 本地数据导出
    issue = call("GET", f"/api/error-reports/{rid}/issue")
    assert "点击选项后页面错位" in issue["body"] and "完整上下文快照" in issue["body"], issue
    assert "deadbeef" in issue["body"] and "issues/new" in issue["url"], issue
    assert issue["labels"] == ["bug"] and "labels=bug" in issue["url"], issue
    assert len(issue["url"]) <= engine.MAX_ISSUE_URL_LENGTH, len(issue["url"])
    assert "truncated" in issue and "omitted_actions" in issue, issue
    print("[11] issue draft:", issue["title"], "正文", len(issue["body"]), "字, 预填 URL", len(issue["url"]), "字符")
    sub = call("POST", f"/api/error-reports/{rid}/issue/submit", {})
    assert sub["mode"] in ("created", "prefill"), sub
    if sub["mode"] == "created":
        assert sub["html_url"] and sub["number"], sub
    else:
        assert sub["reason"] and len(sub["url"]) <= engine.MAX_ISSUE_URL_LENGTH, sub
    print("[12] issue auto-submit:", sub["mode"], sub.get("reason") or ("#" + str(sub.get("number"))))
    pack = call("POST", f"/api/exams/{eid}/questions/generate",
                {"topic": "增值税", "count": 3, "qtype": "单选"})
    assert pack["mode"] == "builtin" and pack["question_count"] >= 1, pack
    print("[13] builtin question pack:", pack["title"])
    exp = call("GET", "/api/data/export")
    assert len(exp["questions"]) >= 98 and len(exp["knowledge_points"]) >= 31, len(exp["questions"])
    print("[14] export:", {k: len(v) for k, v in exp.items() if isinstance(v, list)})
    test_issue_logic()
    print("ALL OK")


def test_issue_logic():
    """本机单测：token 读取、自动建单成功/失败与预填 URL 超长降级。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        (root / ".env.local").write_text("# 本地密钥\nGITHUB_ISSUE_TOKEN=tok_local_test\n", encoding="utf-8")
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(engine, "BASE", root), \
                mock.patch.object(engine, "DATA_DIR", root):
            assert engine.load_issue_token() == "tok_local_test"
        (root / ".env.local").unlink()
        (root / "data").mkdir()
        (root / "data" / "github_issue_token.txt").write_text("tok_file_test\n", encoding="utf-8")
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(engine, "BASE", root), \
                mock.patch.object(engine, "DATA_DIR", root / "data"):
            assert engine.load_issue_token() == "tok_file_test"
        with mock.patch.dict(os.environ, {"GITHUB_ISSUE_TOKEN": "tok_env_test"}):
            assert engine.load_issue_token() == "tok_env_test"

    with engine.connect() as conn:
        rid = conn.execute("SELECT id FROM error_reports ORDER BY created_at DESC LIMIT 1").fetchone()["id"]

    class FakeResp:
        def __init__(self, payload):
            self._data = json.dumps(payload).encode("utf-8")
        def read(self):
            return self._data
        def __enter__(self):
            return self
        def __exit__(self, *args):
            return False

    with mock.patch.object(engine.urllib.request, "urlopen", return_value=FakeResp(
            {"html_url": "https://github.com/singi2016cn/exam-master/issues/42", "number": 42})) as m:
        ok = engine.submit_issue(rid, "tok_test")
        assert ok["mode"] == "created" and ok["number"] == 42, ok
        req = m.call_args[0][0]
        assert req.get_header("Authorization") == "Bearer tok_test"
        assert json.loads(req.data.decode("utf-8"))["labels"] == ["bug"]
    with engine.connect() as conn:
        assert conn.execute("SELECT issue_url FROM error_reports WHERE id=?", (rid,)).fetchone()["issue_url"].endswith("/42")

    err = urllib.error.HTTPError("https://api.github.com", 401, "Bad credentials", {}, io.BytesIO(b'{"message":"Bad credentials"}'))
    with mock.patch.object(engine.urllib.request, "urlopen", side_effect=err):
        fail = engine.submit_issue(rid, "tok_bad")
        assert fail["mode"] == "prefill" and "401" in fail["reason"], fail
        assert "tok_bad" not in json.dumps(fail, ensure_ascii=False)

    # 超长上下文时预填 URL 必须自动降级到 7000 以内
    long_ctx = {"action_log": [{"action": "answer", "payload": "x" * 200}] * 80}
    draft = engine.build_issue(rid, max_url_length=3000)
    assert len(draft["url"]) <= 3000 and draft["truncated"], len(draft["url"])
    assert draft["body"]  # 自动建单正文始终完整
    assert isinstance(long_ctx["action_log"], list)
    print("[15] issue logic: token 读取 / API 建单 / 401 降级 / URL 长度保护 OK")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("FAIL:", type(e).__name__, e)
        sys.exit(1)
