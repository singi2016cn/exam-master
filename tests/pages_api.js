/* 静态版浏览器端引擎端到端测试（Node 运行，无需浏览器）
 * 用法：node tests/pages_api.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIST = path.resolve(__dirname, '..', 'dist');
const store = {};
const sandbox = {
  window: {},
  localStorage: {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
  },
  document: { addEventListener: () => {}, querySelector: () => null },
  console,
  fetch: (p) => {
    if (String(p).endsWith('data/seed.json')) {
      const text = fs.readFileSync(path.join(DIST, 'data', 'seed.json'), 'utf8');
      return Promise.resolve({ ok: true, json: () => Promise.resolve(JSON.parse(text)) });
    }
    return Promise.reject(new Error('unexpected fetch: ' + p));
  },
  URL, Date, Math, JSON, Object, Array, Set, String, Number, Boolean, Error, isFinite,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(DIST, 'local-api.js'), 'utf8'), sandbox);

const api = (method, p, body) => sandbox.window.LOCAL_API(p, {
  method, body: body ? JSON.stringify(body) : undefined,
});
const assert = (cond, msg) => { if (!cond) throw new Error('断言失败：' + msg); };

(async () => {
  const boot = await api('GET', '/api/bootstrap');
  assert(boot.exams.length === 2, '预置 2 场考试');
  assert(boot.exams.reduce((s, e) => s + e.question_count, 0) === 98, '预置 98 题');
  assert(boot.exams.reduce((s, e) => s + e.kp_count, 0) === 31, '预置 31 考点');
  assert(boot.offline === true && boot.issue_auto === false, '静态版离线且 Issue 预填降级');

  // 新建考试 + 大纲搜索与生成
  const created = await api('POST', '/api/exams', { name: '测试考试', duration_min: 30 });
  const search = await api('POST', '/api/syllabus/search', { query: '初级会计 增值税' });
  assert(search.ok_count >= 1, '内置大纲可检索');
  const gen = await api('POST', '/api/syllabus/generate', {
    exam_id: created.id, source_text: '# 第一章 测试\n- [掌握] 概念一\n- [熟悉] 概念二', use_ai: false,
  });
  assert(gen.generated_by === 'local' && gen.new_points === 2, '本地规则生成大纲与考点');
  const pack = await api('POST', '/api/exams/exam-jjfjc/questions/generate',
    { topic: '增值税', count: 3, qtype: '单选' });
  assert(pack.mode === 'builtin' && pack.question_count === 3, '内置按考点抽题精练');

  // 错题专项循环：K010（企业所得税扣除限额）
  const eid = 'exam-jjfjc';
  const stats0 = await api('GET', `/api/exams/${eid}/mastery`);
  const kp = stats0.knowledge_points.find((k) => k.code === 'K010');
  // 先故意答错 K010 的一道题，制造未解决错题
  const p0 = await api('POST', `/api/exams/${eid}/papers/generate`,
    { title: '错题触发卷', count: 20, kp_ids: [kp.id] });
  const paper0 = await api('GET', '/api/papers/' + p0.id).catch(() => null);
  const qForWrong = (await api('GET', `/api/attempts/${(await api('POST', `/api/papers/${p0.id}/attempts`, {})).id}`)).paper.questions[0];
  const a0 = await api('POST', `/api/papers/${p0.id}/attempts`, { mode: 'exam' });
  await api('POST', `/api/attempts/${a0.id}/answer`, { question_id: qForWrong.id, answer: 'ZZZ' });
  await api('POST', `/api/attempts/${a0.id}/flag`, { question_id: qForWrong.id, flagged: true });
  const res0 = await api('POST', `/api/attempts/${a0.id}/submit`, {});
  assert(res0.wrong_kps.includes(kp.id), '错题知识点已记录');
  const st1 = await api('GET', `/api/exams/${eid}/mastery`);
  assert(st1.unresolved_wrongs >= 1, '存在未解决错题');

  // 循环做错题专项卷直到完全掌握
  let mastered = false;
  for (let round = 1; round <= 10; round++) {
    const p = await api('POST', `/api/exams/${eid}/papers/generate`,
      { title: `攻克第${round}轮`, kind: 'wrong_focus', count: 10 });
    assert(p.focus_kps.includes(kp.id), '专项卷聚焦错题考点');
    const a = await api('POST', `/api/papers/${p.id}/attempts`, { mode: 'exam' });
    const att = await api('GET', `/api/attempts/${a.id}`);
    for (const q of att.paper.questions) {
      await api('POST', `/api/attempts/${a.id}/answer`, { question_id: q.id, answer: q.answer });
    }
    await api('POST', `/api/attempts/${a.id}/submit`, {});
    const st = await api('GET', `/api/exams/${eid}/mastery`);
    const k = st.knowledge_points.find((x) => x.id === kp.id);
    if (k.mastered) { mastered = true; break; }
  }
  assert(mastered, '错题循环可直至完全掌握');

  // 一键错误上报与场景还原 / 复现会话
  const rep = await api('POST', '/api/error-reports', {
    exam_id: eid, description: '选项显示异常', category: '选项显示',
    context: { attempt_id: a0.id, paper_id: p0.id, question_id: qForWrong.id,
      current_question: qForWrong, paper_snapshot: { title: p0.title, questions: [qForWrong] },
      answers: { [qForWrong.id]: 'A' }, flagged: [qForWrong.id],
      remaining_seconds: 1234, console_errors: [{ message: 'demo error' }],
      action_log: [{ action: 'answer' }], state_hash: 'abc', client_ts: '2026-12-27T00:00:00' },
  });
  const restored = await api('GET', '/api/error-reports/' + rep.id);
  assert(restored.scene.current_question && restored.scene.remaining_seconds === 1234, '场景还原完整');
  const replay = await api('POST', `/api/error-reports/${rep.id}/replay`, {});
  assert(replay.restored_answers === 1, '复现会话恢复作答');
  const reports = await api('GET', '/api/error-reports');
  assert(reports.reports.length === 1 && reports.reports[0].summary.question_code === qForWrong.code, '上报列表摘要正确');
  await api('POST', `/api/error-reports/${rep.id}/status`, { status: 'fixed' });
  const boot2 = await api('GET', '/api/bootstrap');
  assert(boot2.new_reports === 0, '标记已修复后待处理数归零');

  // Issue 预填正文与降级提交
  const issue = await api('GET', `/api/error-reports/${rep.id}/issue`);
  assert(issue.title.includes('选项显示异常') && issue.body.includes('完整上下文快照'), 'Issue 正文含标题与上下文快照');
  assert(issue.url.startsWith('https://github.com/' + 'singi2016cn/exam-master/issues/new?'), 'Issue 预填链接正确');
  const submitted = await api('POST', `/api/error-reports/${rep.id}/issue/submit`, {});
  assert(submitted.mode === 'prefill' && submitted.reason.includes('静态版'), '静态版自动降级为预填发布页');
  const exported = await api('GET', '/api/data/export');
  assert(exported.exams.length === 3 && exported.error_reports.length === 1, '本地数据导出完整');

  console.log('PAGES LOCAL API E2E OK');
})().catch((e) => { console.error(e); process.exit(1); });
