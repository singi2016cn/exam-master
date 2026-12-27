/* 静态版浏览器端引擎端到端测试（Node 运行，无需浏览器）
 * 用法：node tests/pages_api.js
 * 覆盖两条存储路径：IndexedDB 主库 + localStorage 缓存、以及纯 localStorage 降级。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const BASE = path.resolve(__dirname, '..');
const CODE = fs.readFileSync(path.join(BASE, 'engine.js'), 'utf8');
const SEED = JSON.parse(fs.readFileSync(path.join(BASE, 'data', 'seed.json'), 'utf8'));

function makeIdbMock() {
  const data = new Map();
  return {
    open() {
      const req = {};
      setTimeout(() => {
        req.result = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => {},
          transaction: () => {
            const tx = {};
            tx.objectStore = () => ({
              get(k) {
                const g = {};
                setTimeout(() => { g.result = data.get(k) || null; g.onsuccess && g.onsuccess(); }, 0);
                return g;
              },
              put(v, k) {
                data.set(k, v);
                setTimeout(() => { tx.oncomplete && tx.oncomplete(); }, 0);
              },
              delete(k) {
                data.delete(k);
                setTimeout(() => { tx.oncomplete && tx.oncomplete(); }, 0);
              },
            });
            return tx;
          },
          close() {},
        };
        req.onsuccess && req.onsuccess();
      }, 0);
      return req;
    },
  };
}

function createApi(withIdb, githubMock) {
  const store = {};
  const sandbox = {
    window: {},
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    document: { addEventListener: () => {}, querySelector: () => null },
    console,
    fetch: (p, opts) => {
      const url = String(p);
      if (url.endsWith('data/seed.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(JSON.parse(JSON.stringify(SEED))) });
      }
      if (url.startsWith('https://api.github.com/repos/')) {
        return githubMock(url, opts);
      }
      return Promise.reject(new Error('unexpected fetch: ' + url));
    },
    URL, Date, Math, JSON, Object, Array, Set, Map, String, Number, Boolean, Error, isFinite,
    navigator: { storage: { estimate: async () => ({ usage: 12345, quota: 524288000 }) } },
  };
  if (withIdb) sandbox.indexedDB = makeIdbMock();
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(CODE, sandbox);
  const api = (method, p, body) => sandbox.window.LOCAL_API(p, {
    method, body: body ? JSON.stringify(body) : undefined,
  });
  return { api, store };
}

const assert = (cond, msg) => { if (!cond) throw new Error('断言失败：' + msg); };

async function runSuite(withIdb) {
  const label = withIdb ? 'IndexedDB 主库' : 'localStorage 降级';
  let ghStatus = 201;
  let ghAuth = '';
  const githubMock = (url, opts) => {
    ghAuth = (opts.headers || {}).Authorization || '';
    if (ghStatus === 201) {
      return Promise.resolve({ ok: true, status: 201,
        json: () => Promise.resolve({ html_url: 'https://github.com/singi2016cn/exam-master/issues/42', number: 42 }) });
    }
    return Promise.resolve({ ok: false, status: ghStatus,
      json: () => Promise.resolve({ message: 'Bad credentials' }) });
  };
  const { api, store } = createApi(withIdb, githubMock);

  const boot = await api('GET', '/api/bootstrap');
  assert(boot.exams.length === 2, label + '：预置 2 场考试');
  assert(boot.exams.reduce((s, e) => s + e.question_count, 0) === 98, label + '：预置 98 题');
  assert(boot.exams.reduce((s, e) => s + e.kp_count, 0) === 31, label + '：预置 31 考点');
  assert(boot.offline === true && boot.issue_auto === false, label + '：离线且 Issue 预填降级');
  assert(!!store.exam_master_local_v1, label + '：同步缓存已写入');
  const st0 = await api('GET', '/api/storage/status');
  assert(st0.primary === (withIdb ? 'indexeddb' : 'localStorage'), label + '：存储引擎识别正确');
  assert(st0.counts.questions === 98 && st0.quota.quota > 0, label + '：存储状态与配额信息完整');

  // 新建考试 + 大纲搜索与生成
  const created = await api('POST', '/api/exams', { name: '测试考试', duration_min: 30 });
  const search = await api('POST', '/api/syllabus/search', { query: '初级会计 增值税', extra_text: '补充资料' });
  assert(search.ok_count >= 2 && search.text.includes('补充资料'), label + '：内置大纲与粘贴资料可检索');
  const gen = await api('POST', '/api/syllabus/generate', {
    exam_id: created.id, source_text: '# 第一章 测试\n- [掌握] 概念一\n- [熟悉] 概念二',
  });
  assert(gen.generated_by === 'local' && gen.new_points === 2, label + '：本地规则生成大纲与考点');
  const pack = await api('POST', '/api/exams/exam-jjfjc/questions/generate',
    { topic: '增值税', count: 3, qtype: '单选' });
  assert(pack.mode === 'builtin' && pack.question_count === 3, label + '：内置按考点抽题精练');

  // 错题专项循环：K010（企业所得税扣除限额）
  const eid = 'exam-jjfjc';
  const stats0 = await api('GET', `/api/exams/${eid}/mastery`);
  const kp = stats0.knowledge_points.find((k) => k.code === 'K010');
  const p0 = await api('POST', `/api/exams/${eid}/papers/generate`,
    { title: '错题触发卷', count: 20, kp_ids: [kp.id] });
  const a0 = await api('POST', `/api/papers/${p0.id}/attempts`, { mode: 'exam' });
  const qForWrong = (await api('GET', `/api/attempts/${a0.id}`)).paper.questions[0];
  await api('POST', `/api/attempts/${a0.id}/answer`, { question_id: qForWrong.id, answer: 'ZZZ' });
  await api('POST', `/api/attempts/${a0.id}/flag`, { question_id: qForWrong.id, flagged: true });
  const res0 = await api('POST', `/api/attempts/${a0.id}/submit`, {});
  assert(res0.wrong_kps.includes(kp.id), label + '：错题知识点已记录');
  const st1 = await api('GET', `/api/exams/${eid}/mastery`);
  assert(st1.unresolved_wrongs >= 1, label + '：存在未解决错题');

  let mastered = false;
  for (let round = 1; round <= 10; round++) {
    const p = await api('POST', `/api/exams/${eid}/papers/generate`,
      { title: `攻克第${round}轮`, kind: 'wrong_focus', count: 10 });
    assert(p.focus_kps.includes(kp.id), label + '：专项卷聚焦错题考点');
    const a = await api('POST', `/api/papers/${p.id}/attempts`, { mode: 'exam' });
    const att = await api('GET', `/api/attempts/${a.id}`);
    for (const q of att.paper.questions) {
      await api('POST', `/api/attempts/${a.id}/answer`, { question_id: q.id, answer: q.answer });
    }
    await api('POST', `/api/attempts/${a.id}/submit`, {});
    const st = await api('GET', `/api/exams/${eid}/mastery`);
    if (st.knowledge_points.find((x) => x.id === kp.id).mastered) { mastered = true; break; }
  }
  assert(mastered, label + '：错题循环可直至完全掌握');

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
  assert(restored.scene.current_question && restored.scene.remaining_seconds === 1234, label + '：场景还原完整');
  const replay = await api('POST', `/api/error-reports/${rep.id}/replay`, {});
  assert(replay.restored_answers === 1, label + '：复现会话恢复作答');
  const reports = await api('GET', '/api/error-reports');
  assert(reports.reports.length === 1 && reports.reports[0].summary.question_code === qForWrong.code,
    label + '：上报列表摘要正确');
  await api('POST', `/api/error-reports/${rep.id}/status`, { status: 'fixed' });
  assert((await api('GET', '/api/bootstrap')).new_reports === 0, label + '：标记已修复后待处理数归零');

  // Issue 预填正文与降级提交
  const issue = await api('GET', `/api/error-reports/${rep.id}/issue`);
  assert(issue.title.includes('选项显示异常') && issue.body.includes('完整上下文快照'), label + '：Issue 正文含标题与上下文快照');
  assert(issue.url.startsWith('https://github.com/singi2016cn/exam-master/issues/new?'), label + '：Issue 预填链接正确');
  const submitted = await api('POST', `/api/error-reports/${rep.id}/issue/submit`, {});
  assert(submitted.mode === 'prefill' && submitted.reason.includes('未配置'), label + '：无 token 时降级为预填发布页');

  // 纯前端浏览器 token 直连 GitHub API 自动建单，以及失效降级
  const enabled = await api('POST', '/api/settings', { token: 'tok_demo_only' });
  assert(enabled.issue_auto === true && (await api('GET', '/api/bootstrap')).issue_auto === true,
    label + '：本机 token 启用自动建单');
  const createdIssue = await api('POST', `/api/error-reports/${rep.id}/issue/submit`, {});
  assert(createdIssue.mode === 'created' && createdIssue.number === 42
    && ghAuth === 'Bearer tok_demo_only', label + '：浏览器直连 GitHub API 自动建单');
  const reportsAfter = await api('GET', '/api/error-reports');
  assert(reportsAfter.reports[0].issue_url.includes('/issues/42'), label + '：已保存 Issue 链接');
  ghStatus = 401;
  const failedIssue = await api('POST', `/api/error-reports/${rep.id}/issue/submit`, {});
  assert(failedIssue.mode === 'prefill' && failedIssue.reason.includes('401'), label + '：token 失效自动降级');
  const disabled = await api('POST', '/api/settings', { token: '' });
  assert(disabled.issue_auto === false && (await api('GET', '/api/settings')).has_token === false,
    label + '：清除 token 后停用自动建单');

  const exported = await api('GET', '/api/data/export');
  assert(exported.exams.length === 3 && exported.error_reports.length === 1, label + '：本地数据导出完整');

  // 重置回内置种子数据（同时清空主库与缓存）
  const reset = await api('POST', '/api/data/reset', {});
  assert(reset.exams === 2 && reset.questions === 98, label + '：重置恢复内置数据');
  const st1After = await api('GET', '/api/storage/status');
  assert(st1After.counts.error_reports === 0 && st1After.counts.exams === 2, label + '：重置后存储状态一致');
  console.log('PAGES LOCAL API E2E OK [' + label + ']');
}

(async () => {
  await runSuite(true);
  await runSuite(false);
})().catch((e) => { console.error(e); process.exit(1); });
