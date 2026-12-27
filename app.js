/* 考试精通 · 前端（原生 JS，无构建步骤） */
const S = {
  view: 'overview', exams: [], examId: '', exam: null, mastery: null,
  reports: [], issueUrl: 'https://github.com/singi2016cn/exam-master/issues', issueAuto: false,
  version: window.APP_VERSION || '1.0.0',
  attempt: null, qIndex: 0, timerId: null, endAt: 0,
  sessionStart: Date.now(), actionLog: [], consoleErrors: [], networkErrors: [],
  searchedText: '', searchedSources: [], pendingContext: null, pendingReportId: '',
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const md = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  .replace(/`(.+?)`/g, '<code>$1</code>').replace(/\n/g, '<br>');
const curExam = () => S.exams.find((e) => e.id === S.examId) || null;

function toast(msg) {
  const el = $('toast'); el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}
function logAction(action, extra = {}) {
  S.actionLog.push(Object.assign({
    t: new Date().toISOString(), action,
    elapsed_seconds: Math.round((Date.now() - S.sessionStart) / 1000),
  }, extra));
  if (S.actionLog.length > 120) S.actionLog.splice(0, S.actionLog.length - 120);
}
window.addEventListener('error', (e) => {
  S.consoleErrors.push({ t: new Date().toISOString(), message: e.message,
    source: e.filename, line: e.lineno, col: e.colno });
  if (S.consoleErrors.length > 25) S.consoleErrors.shift();
});
const _origConsoleError = console.error;
console.error = function (...args) {
  S.consoleErrors.push({ t: new Date().toISOString(), message: args.map(String).join(' ').slice(0, 600) });
  if (S.consoleErrors.length > 25) S.consoleErrors.shift();
  _origConsoleError.apply(console, args);
};
async function api(path, opts = {}) {
  if (!window.LOCAL_API) throw new Error('浏览器端引擎未加载（engine.js）');
  return window.LOCAL_API(path, opts);
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });

function simpleHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
}
function kpName(kpId) {
  const k = S.mastery && S.mastery.knowledge_points.find((x) => x.id === kpId);
  return k ? k.name : kpId;
}

// --------------------------------------------------------------------------- #
// 初始化与导航
// --------------------------------------------------------------------------- #
async function init() {
  $('nav').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (b) switchView(b.dataset.view);
  });
  $('exam-select').addEventListener('change', async (e) => {
    S.examId = e.target.value;
    await loadExam(S.examId);
    renderView();
  });
  $('es-report').addEventListener('click', openReportModal);
  $('es-exit').addEventListener('click', () => {
    if (confirm('退出后当前作答会保留，确定退出吗？')) closeSession();
  });
  $('es-prev').addEventListener('click', () => navigate(S.qIndex - 1));
  $('es-next').addEventListener('click', () => navigate(S.qIndex + 1));
  $('es-flag').addEventListener('click', toggleFlag);
  $('es-submit').addEventListener('click', submitExam);
  $('rm-close').addEventListener('click', closeReportModal);
  $('rm-cancel').addEventListener('click', closeReportModal);
  $('rm-send').addEventListener('click', sendReport);
  $('id-close').addEventListener('click', () => $('issue-done-modal').classList.add('hidden'));
  $('id-done').addEventListener('click', () => $('issue-done-modal').classList.add('hidden'));
  $('rp-close').addEventListener('click', () => $('replay-modal').classList.add('hidden'));
  try { await bootstrap(); } catch (e) { toast('加载失败：' + e.message); }
}
async function bootstrap() {
  const d = await api('/api/bootstrap');
  S.exams = d.exams;
  if (d.version) S.version = d.version;
  if ($('app-version')) $('app-version').textContent = 'v' + S.version;
  if (d.issue_url) S.issueUrl = d.issue_url;
  S.issueAuto = !!d.issue_auto;
  $('rm-send').textContent = S.issueAuto ? '提交上报并自动建 Issue' : '提交上报并打开发布页';
  $('mode-badge').textContent = '全内置 · 离线';
  $('exam-select').innerHTML = S.exams.map((e) =>
    `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join('');
  if (!S.examId && S.exams.length) S.examId = S.exams[0].id;
  $('exam-select').value = S.examId;
  if (S.examId) await loadExam(S.examId);
  renderView();
}
async function loadExam(eid) {
  if (!eid) return;
  const [exam, mastery] = await Promise.all([
    api('/api/exams/' + encodeURIComponent(eid)),
    api('/api/exams/' + encodeURIComponent(eid) + '/mastery'),
  ]);
  S.exam = exam; S.mastery = mastery;
}
function switchView(view) {
  S.view = view;
  logAction('switch_view', { view });
  renderView();
}
function renderView() {
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === S.view));
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  $('view-' + S.view).classList.add('active');
  const titles = {
    overview: ['考试总览', '创建考试，掌握从大纲到通关的完整闭环'],
    syllabus: ['大纲与组卷', '自动搜索/生成考试大纲，按掌握度与错题智能组卷'],
    exam: ['模拟考试', '计时作答、实时判分，逐题给出错因与知识点解析'],
    mastery: ['错题与掌握度', '记录每道错题对应知识点，生成专项卷直到完全掌握'],
    reports: ['错误上报与场景还原', '一键上报附带上下文快照，可还原现场并生成 GitHub Issue'],
    feedback: ['本地与反馈', '所有功能内置离线运行，通过 Issue 与反馈持续完善'],
  };
  $('view-title').textContent = titles[S.view][0];
  $('view-sub').textContent = titles[S.view][1];
  const map = {
    overview: renderOverview, syllabus: renderSyllabus, exam: renderExamView,
    mastery: renderMastery, reports: renderReports, feedback: renderFeedback,
  };
  map[S.view]();
}

// --------------------------------------------------------------------------- #
// 1. 总览 / 创建考试
// --------------------------------------------------------------------------- #
function renderOverview() {
  const e = curExam(), m = S.mastery;
  const totalQ = S.exams.reduce((a, x) => a + x.question_count, 0);
  const totalK = S.exams.reduce((a, x) => a + x.kp_count, 0);
  const unresolved = m ? m.unresolved_wrongs : 0;
  const mastered = m ? m.mastered_points : 0;
  $('view-overview').innerHTML = `
    <div class="grid grid-3">
      <div class="card"><div class="stat">${S.exams.length}</div><div class="stat-label">已创建考试</div></div>
      <div class="card"><div class="stat">${totalK}</div><div class="stat-label">知识点（当前考试 ${m ? m.total_points : 0} 个）</div></div>
      <div class="card"><div class="stat">${totalQ}</div><div class="stat-label">题库总量</div></div>
      <div class="card"><div class="stat">${mastered}/${m ? m.total_points : 0}</div><div class="stat-label">当前考试已完全掌握</div></div>
      <div class="card"><div class="stat" style="color:var(--bad)">${unresolved}</div><div class="stat-label">待攻克错题</div></div>
      <div class="card"><div class="stat" style="color:var(--warn)">${m ? m.reports : 0}</div><div class="stat-label">错误上报</div></div>
    </div>
    <div class="card" style="margin-top:16px">
      <div class="card-head"><h2>考试列表</h2><button class="btn btn-primary" id="toggle-create">＋ 创建考试</button></div>
      <div id="create-box" class="hidden" style="background:#fafbfd;border:1px solid var(--line);border-radius:10px;padding:16px;margin-bottom:16px">
        <div class="form-row">
          <div><label>考试名称</label><input id="ce-name" type="text" placeholder="例如：期货从业资格 · 基础知识"></div>
          <div><label>科目/方向</label><input id="ce-subject" type="text" placeholder="例如：期货基础知识"></div>
          <div><label>时长（分钟）</label><input id="ce-duration" type="number" value="60"></div>
          <div><label>合格分</label><input id="ce-pass" type="number" value="60"></div>
        </div>
        <label>考试说明</label><input id="ce-desc" type="text" placeholder="选填：考试年份、题型说明等">
        <div class="btn-row" style="margin-top:14px">
          <button class="btn btn-primary" id="ce-submit">创建并进入大纲</button>
          <span class="muted small">创建后自动检索内置大纲与教材，并可导入或按考点抽题</span>
        </div>
      </div>
      <table><thead><tr><th>考试</th><th>时长 / 合格</th><th>考点</th><th>题目</th><th>试卷</th><th>掌握进度</th><th>操作</th></tr></thead><tbody>
      ${S.exams.map((x) => `<tr>
        <td><strong>${esc(x.name)}</strong><div class="small muted">${esc(x.description || x.subject)}</div></td>
        <td>${x.duration_min} 分钟 / ${x.pass_score} 分</td>
        <td>${x.kp_count}</td><td>${x.question_count}</td><td>${x.paper_count}</td>
        <td><div class="progress ok" style="width:110px"><i style="width:0%"></i></div></td>
        <td><div class="btn-row">
          <button class="btn btn-sm btn-primary" data-act="enter" data-id="${x.id}">进入</button>
          <button class="btn btn-sm" data-act="mock" data-id="${x.id}">模拟考</button>
          <button class="btn btn-sm" data-act="focus" data-id="${x.id}">错题专项</button>
        </div></td></tr>`).join('')}
      </tbody></table>
    </div>
    <div class="card">
      <h2>完整闭环</h2>
      <p class="muted">创建考试 → 自动搜索/生成考试大纲 → 自动生成试卷 → 模拟考试 → 错题知识点记录 → 生成对应错题知识点模拟考试 → 循环直到所有考点达到「完全掌握」（掌握度 5 且连续答对 2 次、无未解决错题）。模拟过程中可一键上报错误并自动冻结上下文，供场景还原与修复。</p>
      <div class="btn-row">
        <span class="tag brand">1 建考试</span><span class="tag brand">2 搜/生大纲</span><span class="tag brand">3 组卷</span>
        <span class="tag brand">4 模考</span><span class="tag brand">5 错题归因</span><span class="tag brand">6 专项复练</span>
        <span class="tag brand">7 完全掌握</span><span class="tag warn">＋一键错误上报与现场还原</span>
      </div>
    </div>`;
  $('toggle-create').onclick = () => $('create-box').classList.toggle('hidden');
  $('ce-submit').onclick = createExam;
  $('view-overview').querySelectorAll('button[data-act]').forEach((b) => {
    b.onclick = async () => {
      S.examId = b.dataset.id; $('exam-select').value = S.examId;
      await loadExam(S.examId);
      if (b.dataset.act === 'enter') switchView('syllabus');
      else if (b.dataset.act === 'mock') { switchView('exam'); renderExamView({ autoPaper: true }); }
      else { switchView('mastery'); renderMastery({ autoFocus: true }); }
    };
  });
}
async function createExam() {
  const name = $('ce-name').value.trim();
  if (!name) return toast('请填写考试名称');
  try {
    const d = await post('/api/exams', {
      name, subject: $('ce-subject').value.trim() || name,
      duration_min: Number($('ce-duration').value || 60),
      pass_score: Number($('ce-pass').value || 60),
      description: $('ce-desc').value.trim(),
    });
    toast('已创建考试：' + d.name);
    S.examId = d.id; await bootstrap(); switchView('syllabus');
    $('sy-query').value = name;
    await doSearchSyllabus();
  } catch (e) { toast('创建失败：' + e.message); }
}

// --------------------------------------------------------------------------- #
// 2. 大纲与组卷
// --------------------------------------------------------------------------- #
function renderSyllabus() {
  const e = S.exam; if (!e) return;
  const syl = (e.syllabi || [])[0];
  $('view-syllabus').innerHTML = `
    <div class="grid grid-2">
      <div class="card">
        <div class="card-head"><h2>① 自动搜索考试大纲</h2><span class="tag">内置考纲与教材 · 离线检索</span></div>
        <label>搜索关键词（考试名称或科目）</label>
        <input id="sy-query" type="text" value="${esc(e.subject || e.name)}">
        <label>补充本地资料（选填，粘贴考纲或教材片段）</label>
        <textarea id="sy-extra" rows="2" placeholder="把本地考纲/教材内容粘贴到这里，将与内置资料一起解析"></textarea>
        <div class="btn-row" style="margin-top:12px">
          <button class="btn btn-primary" id="sy-search">检索内置资料</button>
          <button class="btn" id="sy-generate">生成结构化大纲与考点</button>
        </div>
        <div id="sy-search-result" style="margin-top:14px"></div>
      </div>
      <div class="card">
        <div class="card-head"><h2>② 当前考试大纲</h2>
          <span class="tag ${syl ? 'brand' : ''}">${syl ? '内置生成/导入' : '未生成'}</span></div>
        <div id="sy-content" style="max-height:320px;overflow:auto;font-size:13px">${syl ? md(syl.content.slice(0, 6000)) : '<p class="muted">点击左侧「生成结构化大纲与考点」</p>'}</div>
        <p class="small muted" style="margin-top:10px">已沉淀 ${S.mastery ? S.mastery.total_points : 0} 个知识点，与每道题双向绑定。</p>
      </div>
    </div>
    <div class="grid grid-2" style="margin-top:16px">
      <div class="card">
        <div class="card-head"><h2>③ 自动生成试卷</h2><span class="tag">按题型 / 难度 / 薄弱考点</span></div>
        <div class="form-row">
          <div><label>试卷标题</label><input id="gp-title" type="text" placeholder="自动模拟卷"></div>
          <div><label>题量</label><input id="gp-count" type="number" value="20" min="1" max="100"></div>
          <div><label>组卷方式</label><select id="gp-kind" class="select">
            <option value="mock">全考点模拟</option><option value="wrong_focus">错题知识点专项</option></select></div>
        </div>
        <label>题型（不选=全部）</label>
        <div class="btn-row" id="gp-qtypes">
          <label style="display:inline-flex;gap:4px;align-items:center"><input type="checkbox" value="单选" checked>单选</label>
          <label style="display:inline-flex;gap:4px;align-items:center"><input type="checkbox" value="多选" checked>多选</label>
          <label style="display:inline-flex;gap:4px;align-items:center"><input type="checkbox" value="判断" checked>判断</label>
        </div>
        <div class="btn-row" style="margin-top:14px"><button class="btn btn-primary" id="gp-submit">生成试卷</button></div>
      </div>
      <div class="card">
        <div class="card-head"><h2>题库导入 / 内置按考点抽题</h2><span class="tag">全离线</span></div>
        <label>粘贴题目（JSON 数组，或每行「题干 / A. / B. / 答案：A / 解析：…」）</label>
        <textarea id="qi-text" rows="3" placeholder='[{"stem":"...","options":[{"key":"A","text":"..."}],"answer":"A","explanation":"...","kp_name":"..."}]'></textarea>
        <label>抽题关键词（考点或科目；留空=优先薄弱考点）</label>
        <input id="qi-topic" type="text" placeholder="例如：增值税、固定资产、劳动合同">
        <div class="btn-row" style="margin-top:10px">
          <button class="btn" id="qi-import">导入题目</button>
          <button class="btn btn-primary" id="qi-builtin">内置抽题精练（3 题）</button>
        </div>
      </div>
    </div>
    <div class="card" style="margin-top:16px">
      <div class="card-head"><h2>已生成试卷</h2></div>
      <table><thead><tr><th>试卷</th><th>类型</th><th>题量</th><th>总分</th><th>时长</th><th>操作</th></tr></thead><tbody>
      ${(e.papers || []).map((p) => `<tr>
        <td><strong>${esc(p.title)}</strong></td>
        <td><span class="tag ${p.kind === 'wrong_focus' ? 'warn' : 'brand'}">${p.kind === 'wrong_focus' ? '错题专项' : '模拟卷'}</span></td>
        <td>${p.question_count}</td><td>${p.total_score}</td><td>${p.duration_min} 分钟</td>
        <td><button class="btn btn-sm btn-primary" data-start-paper="${p.id}">开始考试</button></td>
      </tr>`).join('') || '<tr><td colspan="6" class="muted">暂无试卷</td></tr>'}
      </tbody></table>
    </div>`;
  $('sy-search').onclick = doSearchSyllabus;
  $('sy-generate').onclick = doGenerateSyllabus;
  $('gp-submit').onclick = doGeneratePaper;
  $('qi-import').onclick = doImportQuestions;
  $('qi-builtin').onclick = doBuiltinQuestions;
  $('view-syllabus').querySelectorAll('button[data-start-paper]').forEach((b) => {
    b.onclick = () => startExam(b.dataset.startPaper, 'exam');
  });
}
async function doSearchSyllabus() {
  const box = $('sy-search-result');
  box.innerHTML = '<p class="muted">正在检索内置资料…</p>';
  try {
    const d = await post('/api/syllabus/search', {
      query: $('sy-query').value.trim() || curExam().name,
      extra_text: $('sy-extra').value.trim(),
    });
    S.searchedText = d.text; S.searchedSources = d.sources;
    box.innerHTML = `<div class="small muted">找到 ${d.ok_count} 个可用来源</div>` +
      d.sources.map((s) => `<div style="padding:8px 0;border-bottom:1px solid var(--line)">
        <span class="tag ${s.status === 'ok' ? 'ok' : 'bad'}">${s.status === 'ok' ? '可用' : '失败'}</span>
        <strong>${esc(s.title)}</strong>
        <div class="small muted">${esc(s.error || (s.chars + ' 字 · ' + s.kind))}</div></div>`).join('');
    toast('搜索完成，可用来源 ' + d.ok_count + ' 个');
  } catch (e) { box.innerHTML = '<p class="muted">搜索失败：' + esc(e.message) + '</p>'; }
}
async function doGenerateSyllabus() {
  try {
    const d = await post('/api/syllabus/generate', {
      exam_id: S.examId, source_text: S.searchedText || '',
    });
    toast('已生成大纲，新增 ' + d.new_points + ' 个考点（内置离线引擎）');
    await loadExam(S.examId); renderView();
  } catch (e) { toast('生成失败：' + e.message); }
}
async function doGeneratePaper() {
  const qtypes = Array.from($('gp-qtypes').querySelectorAll('input:checked')).map((x) => x.value);
  try {
    const d = await post('/api/exams/' + S.examId + '/papers/generate', {
      title: $('gp-title').value.trim(), count: Number($('gp-count').value || 20),
      kind: $('gp-kind').value, qtypes,
    });
    toast(`已生成 ${d.question_count} 题，总分 ${d.total_score}`);
    await loadExam(S.examId); renderView();
  } catch (e) { toast('组卷失败：' + e.message); }
}
async function doImportQuestions() {
  try {
    const d = await post('/api/exams/' + S.examId + '/questions/import', { text: $('qi-text').value });
    toast('成功导入 ' + d.imported + ' 道题');
    await bootstrap(); renderView();
  } catch (e) { toast('导入失败：' + e.message); }
}
async function doBuiltinQuestions() {
  try {
    const d = await post('/api/exams/' + S.examId + '/questions/generate', {
      topic: $('qi-topic').value.trim(), count: 3, qtype: '单选',
    });
    toast('已生成内置精练卷：' + d.title + '（' + d.question_count + ' 题）');
    await loadExam(S.examId); renderView();
  } catch (e) { toast(e.message); }
}

// --------------------------------------------------------------------------- #
// 3. 模拟考试
// --------------------------------------------------------------------------- #
function renderExamView(opts = {}) {
  const e = S.exam; if (!e) return;
  const inProgress = (e.attempts || []).find((a) => a.status === 'in_progress');
  const last = (e.attempts || []).find((a) => a.status === 'submitted');
  $('view-exam').innerHTML = `
    <div class="grid grid-2">
      <div class="card">
        <div class="card-head"><h2>选择试卷开始模拟考试</h2>
          <button class="btn btn-sm btn-primary" id="ev-new-paper">＋ 生成新卷</button></div>
        ${(e.papers || []).map((p) => `<div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid var(--line)">
          <div><strong>${esc(p.title)}</strong><div class="small muted">${p.question_count} 题 · ${p.total_score} 分 · ${p.duration_min} 分钟 · ${p.kind === 'wrong_focus' ? '错题专项' : '模拟卷'}</div></div>
          <button class="btn btn-sm btn-primary" data-start="${p.id}">开始</button></div>`).join('')}
        ${inProgress ? `<div class="btn-row" style="margin-top:12px"><button class="btn" id="ev-resume">继续未完成的答题（${esc(inProgress.id)}）</button></div>` : ''}
      </div>
      <div class="card">
        <div class="card-head"><h2>最近一次成绩</h2></div>
        ${last && last.score != null ? `
          <div class="stat" style="color:${last.passed ? 'var(--ok)' : 'var(--bad)'}">${last.score} 分</div>
          <p class="muted">${last.passed ? '✅ 已通过' : '❌ 未通过'} · ${esc(last.id)}</p>
          <div class="btn-row"><button class="btn" id="ev-review">查看逐题解析</button>
          <button class="btn btn-primary" id="ev-focus">针对错题生成专项卷</button></div>
          <div id="ev-review-box"></div>` : '<p class="muted">还没有交卷记录，先选一份试卷开始吧。</p>'}
      </div>
    </div>`;
  $('view-exam').querySelectorAll('button[data-start]').forEach((b) => {
    b.onclick = () => startExam(b.dataset.start, 'exam');
  });
  if ($('ev-resume')) $('ev-resume').onclick = () => resumeAttempt(inProgress.id);
  if ($('ev-new-paper')) $('ev-new-paper').onclick = () => { switchView('syllabus'); };
  if ($('ev-focus')) $('ev-focus').onclick = () => generateFocusPaper();
  if ($('ev-review')) $('ev-review').onclick = async () => {
    const a = await api('/api/attempts/' + last.id);
    $('ev-review-box').innerHTML = renderReview(a.result);
  };
  if (opts.autoPaper && e.papers && e.papers.length) startExam(e.papers[0].id, 'exam');
}
function renderReview(res) {
  if (!res || !res.details) return '';
  return `<div style="margin-top:14px">
    <h3>逐题讲评（${res.correct_count}/${res.total_count} 正确）</h3>
    ${res.details.map((d, i) => `<div style="padding:10px 0;border-top:1px solid var(--line)">
      <div><span class="tag ${d.correct ? 'ok' : 'bad'}">${d.correct ? '正确' : '错误'}</span>
        <strong> 第 ${i + 1} 题 · ${esc(d.code)}</strong>
        <span class="muted small">知识点：${esc(kpName(d.kp_id))} · ${esc(d.qtype)} · 得 ${d.got}/${d.score}</span></div>
      <div style="margin-top:4px">${md(d.stem)}</div>
      ${!d.correct ? `<div class="small" style="color:var(--bad);margin-top:4px">你的答案：<strong>${esc(d.user_answer || '未作答')}</strong>　正确答案：<strong>${esc(d.correct_answer)}</strong></div>` : ''}
      <div class="explain"><strong>解析：</strong>${md(d.explanation)}<div class="small muted" style="margin-top:6px">出处：${esc(d.source)}</div></div>
    </div>`).join('')}</div>`;
}
async function startExam(paperId, mode = 'exam') {
  try {
    const a = await post('/api/papers/' + encodeURIComponent(paperId) + '/attempts', { mode });
    await resumeAttempt(a.id);
  } catch (e) { toast('启动考试失败：' + e.message); }
}
async function resumeAttempt(aid) {
  try {
    const a = await api('/api/attempts/' + encodeURIComponent(aid));
    S.attempt = a; S.qIndex = 0; S.sessionStart = Date.now();
    S.actionLog = [{ t: new Date().toISOString(), action: a.mode === 'replay' ? 'open_replay_session' : 'start_exam',
      attempt_id: a.id, paper_id: a.paper_id }];
    $('exam-session').classList.remove('hidden');
    $('es-title').textContent = a.exam.name + ' · ' + a.paper.title;
    $('es-mode').textContent = a.mode === 'replay' ? '场景复现（只读来源上报 #' + a.source_report_id + '）' : '模拟考试';
    S.endAt = new Date(a.deadline_at).getTime();
    clearInterval(S.timerId);
    S.timerId = setInterval(tickTimer, 500);
    renderQuestion();
    tickTimer();
  } catch (e) { toast('恢复答题失败：' + e.message); }
}
function closeSession() {
  clearInterval(S.timerId); S.timerId = null; S.attempt = null;
  $('exam-session').classList.add('hidden');
  renderView();
}
function tickTimer() {
  if (!S.attempt) return;
  const left = S.attempt.status === 'submitted' ? 0 : Math.floor((S.endAt - Date.now()) / 1000);
  const el = $('es-timer'); el.textContent = fmtTime(left);
  el.classList.toggle('urgent', left < 300);
  if (left <= 0 && S.attempt.status === 'in_progress') {
    toast('考试时间到，自动交卷');
    submitExam(true);
  }
}
function qs() { return (S.attempt && S.attempt.paper.questions) || []; }
function curQ() { return qs()[S.qIndex] || null; }
function renderQuestion() {
  const q = curQ(); if (!q) return;
  const ans = S.attempt.answers[q.id] || '';
  const chosen = String(ans).split('');
  const multi = q.qtype === '多选';
  const kp = (S.mastery && S.mastery.knowledge_points.find((x) => x.id === q.kp_id)) || {};
  $('es-progress').textContent = `第 ${S.qIndex + 1} / ${qs().length} 题 · 已答 ${Object.keys(S.attempt.answers).length} 题 · 知识点：${kp.name || q.kp_id}`;
  $('es-question').innerHTML = `
    <div class="q-meta">
      <span class="tag brand">${esc(q.code)}</span><span class="tag">${esc(q.qtype)}</span>
      <span class="tag">难度 ${q.difficulty}</span><span class="tag">${q.score} 分</span>
      <span class="tag ${kp.mastered ? 'ok' : 'warn'}">掌握度 ${kp.mastery == null ? 0 : kp.mastery}/5</span>
    </div>
    <div class="q-stem">${md(q.stem)}</div>
    <div>${(q.options || []).map((o) => `<label class="opt ${chosen.includes(o.key) ? 'selected' : ''}">
      <input type="${multi ? 'checkbox' : 'radio'}" name="opt" value="${esc(o.key)}" ${chosen.includes(o.key) ? 'checked' : ''}>
      <span><strong>${esc(o.key)}.</strong> ${md(o.text)}</span></label>`).join('')}</div>`;
  $('es-question').querySelectorAll('input[name=opt]').forEach((inp) => {
    inp.onchange = () => selectOption(inp.value);
  });
  $('es-flag').textContent = (S.attempt.flagged || []).includes(q.id) ? '🚩 已标记' : '🚩 标记';
  renderCards();
}
function renderCards() {
  $('es-cards').innerHTML = qs().map((q, i) => {
    const done = !!S.attempt.answers[q.id];
    const flag = (S.attempt.flagged || []).includes(q.id);
    return `<button class="qcard ${done ? 'done' : ''} ${i === S.qIndex ? 'current' : ''} ${flag ? 'flagged' : ''}" data-i="${i}">${i + 1}</button>`;
  }).join('');
  $('es-cards').querySelectorAll('button').forEach((b) => {
    b.onclick = () => navigate(Number(b.dataset.i));
  });
}
function selectOption(key) {
  const q = curQ(); if (!q || S.attempt.status !== 'in_progress') return;
  let val;
  if (q.qtype === '多选') {
    const set = new Set(String(S.attempt.answers[q.id] || '').split(''));
    if (set.has(key)) set.delete(key); else set.add(key);
    val = Array.from(set).sort().join('');
  } else val = key;
  S.attempt.answers[q.id] = val;
  logAction('answer', { question_id: q.id, answer: val });
  post('/api/attempts/' + S.attempt.id + '/answer', {
    question_id: q.id, answer: val,
    event: { elapsed_seconds: Math.round((Date.now() - S.sessionStart) / 1000) },
  }).catch((e) => toast('保存答案失败：' + e.message));
  renderQuestion();
}
function navigate(i) {
  if (i < 0 || i >= qs().length) return;
  S.qIndex = i;
  logAction('view_question', { question_id: curQ().id, index: i + 1 });
  renderQuestion();
}
function toggleFlag() {
  const q = curQ(); if (!q) return;
  const set = new Set(S.attempt.flagged || []);
  const flag = !set.has(q.id);
  if (flag) set.add(q.id); else set.delete(q.id);
  S.attempt.flagged = Array.from(set);
  logAction('flag', { question_id: q.id, flagged: flag });
  post('/api/attempts/' + S.attempt.id + '/flag', { question_id: q.id, flagged: flag }).catch(() => {});
  renderQuestion();
}
async function submitExam(auto = false) {
  const unanswered = qs().filter((q) => !S.attempt.answers[q.id]).length;
  if (!auto && unanswered && !confirm(`还有 ${unanswered} 题未作答，确定交卷吗？`)) return;
  try {
    const res = await post('/api/attempts/' + S.attempt.id + '/submit', {});
    logAction('submit', { score: res.score });
    const reportId = S.attempt.source_report_id;
    const replay = S.attempt.mode === 'replay';
    closeSession();
    await loadExam(S.examId);
    $('view-exam').innerHTML = `
      <div class="card">
        <div class="card-head"><h2>交卷结果 ${replay ? '（场景复现）' : ''}</h2>
          <span class="tag ${res.passed ? 'ok' : 'bad'}">${res.passed ? '通过' : '未通过'}</span></div>
        <div class="stat" style="color:${res.passed ? 'var(--ok)' : 'var(--bad)'}">${res.score} / ${res.full_score} 分</div>
        <p class="muted">答对 ${res.correct_count}/${res.total_count} 题 · 合格线 ${res.pass_score} 分 · 涉及错题知识点 ${res.wrong_kps.length} 个</p>
        <div class="btn-row" style="margin:14px 0">
          ${res.wrong_kps.length ? '<button class="btn btn-primary" id="res-focus">针对本次错题生成专项卷</button>' : '<button class="btn btn-primary" id="res-again">再练一轮巩固</button>'}
          <button class="btn" id="res-mastery">查看掌握度</button>
          ${reportId ? `<button class="btn" id="res-report">回到上报场景</button>` : ''}
        </div>
        ${renderReview(res)}
      </div>`;
    const focus = $('res-focus');
    if (focus) focus.onclick = () => generateFocusPaper();
    if ($('res-again')) $('res-again').onclick = () => renderExamView({ autoPaper: true });
    $('res-mastery').onclick = () => switchView('mastery');
    if ($('res-report')) $('res-report').onclick = () => openReplay(reportId);
  } catch (e) { toast('交卷失败：' + e.message); }
}
async function generateFocusPaper() {
  try {
    const d = await post('/api/exams/' + S.examId + '/papers/generate',
      { title: '错题知识点专项卷', kind: 'wrong_focus', count: 20 });
    toast(`已生成错题专项卷：${d.question_count} 题，聚焦 ${d.focus_kps.length} 个薄弱考点`);
    await loadExam(S.examId);
    startExam(d.id, 'exam');
  } catch (e) { toast('组卷失败：' + e.message); }
}

// --------------------------------------------------------------------------- #
// 4. 错题与掌握度
// --------------------------------------------------------------------------- #
function renderMastery(opts = {}) {
  const m = S.mastery; if (!m) return;
  $('view-mastery').innerHTML = `
    <div class="card">
      <div class="card-head"><div>
        <h2>掌握进度 ${m.all_mastered ? '✅ 全部考点已完全掌握' : ''}</h2>
        <p class="muted">「完全掌握」= 掌握度 5/5 + 连续答对 2 次 + 该考点无未解决错题。未掌握考点会自动进入下一轮专项卷。</p>
      </div><div class="btn-row">
        <button class="btn btn-primary" id="ma-focus">${m.unresolved_wrongs ? '生成错题知识点专项卷' : '攻克剩余未掌握考点'}</button>
      </div></div>
      <div class="progress ${m.all_mastered ? 'ok' : ''}"><i style="width:${m.total_points ? (m.mastered_points / m.total_points * 100) : 0}%"></i></div>
      <p class="small muted" style="margin-top:8px">完全掌握 ${m.mastered_points}/${m.total_points} · 平均掌握度 ${m.avg_mastery} · 待解决错题 ${m.unresolved_wrongs} · 累计交卷 ${m.attempts} 次</p>
    </div>
    <div class="card">
      <div class="card-head"><h2>知识点掌握明细</h2></div>
      <table><thead><tr><th>ID</th><th>知识点</th><th>模块</th><th>掌握度</th><th>连对</th><th>错题</th><th>状态</th></tr></thead><tbody>
      ${m.knowledge_points.map((k) => `<tr>
        <td><code>${esc(k.code)}</code></td><td><strong>${esc(k.name)}</strong></td>
        <td class="small muted">${esc(k.module)}</td>
        <td style="min-width:130px"><div class="progress ${k.mastered ? 'ok' : ''}"><i style="width:${k.mastery / 5 * 100}%"></i></div><span class="small muted">${k.mastery}/5</span></td>
        <td>${k.streak}</td><td>${k.unresolved ? `<span class="tag bad">${k.unresolved} 未解决</span>` : (k.wrong_count || 0)}</td>
        <td><span class="tag ${k.mastered ? 'ok' : (k.unresolved ? 'bad' : 'warn')}">${k.mastered ? '完全掌握' : (k.unresolved ? '待攻克' : '学习中')}</span></td>
      </tr>`).join('')}
      </tbody></table>
    </div>
    <div class="card">
      <div class="card-head"><h2>错题知识点记录</h2></div>
      <table><thead><tr><th>时间</th><th>知识点</th><th>你的答案</th><th>正确答案</th><th>次数</th><th>状态</th></tr></thead><tbody>
      ${m.wrong_records.map((w) => `<tr>
        <td class="small muted">${esc(w.last_wrong_at || w.created_at)}</td>
        <td>${esc(w.kp_name)}</td><td><code>${esc(w.user_answer || '未答')}</code></td>
        <td><code>${esc(w.correct_answer)}</code></td><td>${w.count}</td>
        <td><span class="tag ${w.resolved ? 'ok' : 'bad'}">${w.resolved ? '已消解' : '待攻克'}</span></td>
      </tr>`).join('') || '<tr><td colspan="6" class="muted">暂无错题记录</td></tr>'}
      </tbody></table>
    </div>`;
  $('ma-focus').onclick = generateFocusPaper;
  if (opts.autoFocus && !m.all_mastered) generateFocusPaper();
}

// --------------------------------------------------------------------------- #
// 5. 错误上报与场景还原
// --------------------------------------------------------------------------- #
async function renderReports() {
  try {
    const d = await api('/api/error-reports');
    S.reports = d.reports;
    $('view-reports').innerHTML = `
      <div class="card">
        <div class="card-head"><h2>错误上报列表</h2><span class="muted small">共 ${d.reports.length} 条 · 每条都保存完整上下文快照</span></div>
        <table><thead><tr><th>时间</th><th>类型 / 等级</th><th>用户描述</th><th>场景摘要</th><th>状态</th><th>操作</th></tr></thead><tbody>
        ${d.reports.map((r) => `<tr>
          <td class="small muted">${esc(r.created_at)}</td>
          <td>${esc(r.category)}<div class="small muted">${esc(r.severity)}</div></td>
          <td>${esc(r.description)}</td>
          <td class="small muted">${esc(r.summary.paper_title)} · ${esc(r.summary.question_code || '-')} · 剩余 ${fmtTime(r.summary.remaining_seconds)} · 异常 ${r.summary.console_errors + r.summary.network_errors}</td>
          <td><span class="tag ${r.status === 'fixed' ? 'ok' : 'warn'}">${r.status === 'fixed' ? '已修复' : '待处理'}</span></td>
          <td><div class="btn-row">
            <button class="btn btn-sm btn-primary" data-replay="${r.id}">还原场景</button>
            <button class="btn btn-sm" data-issue="${r.id}">📤 自动建 Issue</button>
            <button class="btn btn-sm" data-copy="${r.id}">复制正文</button>
          </div>${r.issue_url ? `<div class="small" style="margin-top:6px"><a href="${esc(r.issue_url)}" target="_blank" rel="noopener noreferrer">已创建 Issue ↗</a></div>` : ''}</td>
        </tr>`).join('') || '<tr><td colspan="6" class="muted">暂无上报。模拟考试时点击右上角「⚠️ 上报错误」即可生成一条可还原的记录。</td></tr>'}
        </tbody></table>
      </div>
      <div class="card">
        <h2>上下文如何还原考试场景并反馈问题</h2>
        <p class="muted">用户点击上报时，前端自动冻结：考试与试卷快照、当前题目与选项、已作答案、标记、倒计时剩余秒数、最近 40 条操作轨迹、浏览器控制台报错、网络请求失败、视口与 UA、DOM 选中态与状态哈希。服务端保存后，「还原场景」按快照复原冻结瞬间的答题界面；「启动复现会话」还能带着相同答案与计时继续操作，直接复现问题。点「自动建 Issue」会用本地 token 调 GitHub API 直接创建带 <code>bug</code> 标签的 Issue 并打开它；未配置或 token 失效时自动退回预填发布页，也可「复制正文」手动提交。</p>
      </div>`;
    $('view-reports').querySelectorAll('button[data-replay]').forEach((b) => {
      b.onclick = () => openReplay(b.dataset.replay);
    });
    $('view-reports').querySelectorAll('button[data-issue]').forEach((b) => {
      b.onclick = () => submitIssue(b.dataset.issue, window.open('about:blank', '_blank'));
    });
    $('view-reports').querySelectorAll('button[data-copy]').forEach((b) => {
      b.onclick = () => copyIssue(b.dataset.copy);
    });
  } catch (e) { toast('加载上报失败：' + e.message); }
}
function collectContext() {
  const a = S.attempt;
  const q = curQ();
  const answers = a ? a.answers : {};
  const flagged = a ? (a.flagged || []) : [];
  const remain = a && a.status !== 'submitted' ? Math.floor((S.endAt - Date.now()) / 1000) : 0;
  const elapsed = a ? Math.round((Date.now() - new Date(a.started_at).getTime()) / 1000) : 0;
  const selected = q ? String(answers[q.id] || '').split('') : [];
  const dom = {
    question_text: $('es-question').querySelector('.q-stem')?.textContent || '',
    options: Array.from($('es-question').querySelectorAll('.opt')).map((o) => ({
      text: o.textContent.trim(), selected: o.classList.contains('selected') })),
    selected_keys: selected, timer_text: $('es-timer').textContent,
    progress_text: $('es-progress').textContent,
  };
  const ctx = {
    exam_id: a ? a.exam_id : S.examId, exam_name: a ? a.exam.name : (curExam() || {}).name,
    paper_id: a ? a.paper_id : '', paper_title: a ? a.paper.title : '',
    attempt_id: a ? a.id : '', mode: a ? a.mode : '',
    question_id: q ? q.id : '', question_index: S.qIndex + 1,
    current_question: q || null,
    paper_snapshot: a ? { id: a.paper.id, title: a.paper.title, questions: a.paper.questions } : null,
    answers, flagged,
    remaining_seconds: remain, elapsed_seconds: elapsed,
    started_at: a ? a.started_at : '', deadline_at: a ? a.deadline_at : '',
    client_ts: new Date().toISOString(),
    url: location.href, viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
    user_agent: navigator.userAgent, locale: navigator.language, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    app_version: S.version,
    action_log: S.actionLog.slice(-40),
    console_errors: S.consoleErrors.slice(-20),
    network_errors: S.networkErrors.slice(-20),
    dom_snapshot: dom,
  };
  ctx.state_hash = simpleHash(JSON.stringify({
    attempt_id: ctx.attempt_id, question_id: ctx.question_id, answers, flagged,
    remaining_seconds: remain,
  }));
  return ctx;
}
function openReportModal() {
  S.pendingContext = collectContext();
  $('rm-category').value = '题目内容';
  $('rm-severity').value = 'normal';
  $('rm-desc').value = '';
  const preview = {
    考试: S.pendingContext.exam_name, 试卷: S.pendingContext.paper_title,
    当前题号: S.pendingContext.question_index + ' / ' + qs().length,
    已作答: Object.keys(S.pendingContext.answers).length + ' 题',
    剩余时间: fmtTime(S.pendingContext.remaining_seconds),
    操作轨迹: S.pendingContext.action_log.length + ' 条',
    控制台异常: S.pendingContext.console_errors.length + ' 条',
    网络异常: S.pendingContext.network_errors.length + ' 条',
    状态哈希: S.pendingContext.state_hash,
  };
  $('rm-context').textContent = JSON.stringify(preview, null, 2);
  $('report-modal').classList.remove('hidden');
  logAction('open_report_modal', { question_id: S.pendingContext.question_id });
}
function closeReportModal() { $('report-modal').classList.add('hidden'); }
async function sendReport() {
  const desc = $('rm-desc').value.trim();
  if (!desc) return toast('请填写具体问题描述');
  // 在点击的同步上下文里预开窗口，避免异步建单后被浏览器拦截弹窗
  const prefillWindow = window.open('about:blank', '_blank');
  try {
    const d = await post('/api/error-reports', {
      exam_id: S.pendingContext.exam_id,
      category: $('rm-category').value, severity: $('rm-severity').value,
      description: desc, context: S.pendingContext,
    });
    logAction('submit_report', { report_id: d.id });
    closeReportModal();
    toast('已上报 ' + d.id + '，正在提交 Issue…');
    await submitIssue(d.id, prefillWindow);
  } catch (e) {
    if (prefillWindow && !prefillWindow.closed) prefillWindow.close();
    toast('上报失败：' + e.message);
  }
}
function openIssueWindow(win, url) {
  if (win && !win.closed) {
    try { win.location.href = url; return true; } catch (_) { /* 兜底 */ }
  }
  return false;
}
async function submitIssue(rid, prefillWindow) {
  const win = prefillWindow || window.open('about:blank', '_blank');
  try {
    const d = await post('/api/error-reports/' + encodeURIComponent(rid) + '/issue/submit', {});
    const url = d.mode === 'created' ? d.html_url : d.url;
    const opened = openIssueWindow(win, url);
    if (!opened) {
      try { navigator.clipboard?.writeText(url); } catch (_) { /* 忽略 */ }
    }
    showIssueDone({
      created: d.mode === 'created', url, number: d.number,
      reason: d.reason, truncated: d.truncated, omitted: d.omitted_actions,
      opened, title: d.title, reportId: rid,
    });
    if (S.view === 'reports') renderReports();
  } catch (e) {
    if (win && !win.closed) win.close();
    toast('提交 Issue 失败：' + e.message);
  }
}
function showIssueDone(p) {
  $('id-title').textContent = p.created
    ? (p.number ? '✅ 已自动创建 Issue #' + p.number : '✅ 已自动创建 Issue')
    : '📤 已生成预填发布页';
  $('id-link').href = p.url;
  $('id-link').textContent = p.created ? '查看 Issue' : '打开发布页';
  $('id-body').innerHTML = `
    <ul class="timeline" style="padding-left:18px;margin:6px 0 10px">
      <li>上报 ID：<code>${esc(p.reportId)}</code> · 标题：${esc(p.title)}</li>
      <li>${p.created
        ? '已通过本机浏览器 token 直连 GitHub API 自动建单（标签 <code>bug</code>），问题类型、描述与完整冻结上下文已写入正文，不受 URL 长度限制。'
        : '已打开 GitHub 新建 Issue 页并预填标题与正文（标签 <code>bug</code>），点「Submit new issue」即可完成提交。'}</li>
      ${p.reason ? `<li class="err-box">自动建单未执行：${esc(p.reason)}（token 未配置、失效或网络异常时自动降级，不影响上报保存）</li>` : ''}
      ${p.truncated ? `<li class="err-box">预填模式受 URL 长度限制，已省略较早的 ${p.omitted} 条操作轨迹；自动建单可提交完整快照。</li>` : ''}
      ${!p.opened ? '<li>浏览器拦截了弹窗，链接已复制到剪贴板，请点下方按钮手动打开。</li>' : ''}
    </ul>`;
  $('issue-done-modal').classList.remove('hidden');
}
async function copyIssue(rid) {
  try {
    const d = await api('/api/error-reports/' + encodeURIComponent(rid) + '/issue');
    try { await navigator.clipboard.writeText(d.body); }
    catch (_) {
      const ta = document.createElement('textarea');
      ta.value = d.body; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
    }
    toast('已复制 Issue 正文（含冻结上下文快照）');
    if (confirm('Issue 正文已复制，包含问题类型、描述与完整上下文快照。\n是否打开 GitHub 新建 Issue 页面粘贴提交？')) {
      window.open(d.url, '_blank');
    }
  } catch (e) { toast('生成 Issue 失败：' + e.message); }
}
async function openReplay(rid) {
  try {
    const d = await api('/api/error-reports/' + encodeURIComponent(rid));
    S.pendingReportId = rid;
    const r = d.report, sc = d.scene, q = sc.current_question;
    const answers = sc.answers || {};
    $('rp-content').innerHTML = `
      <div class="grid grid-2">
        <div class="card" style="margin:0">
          <h3>上报信息</h3>
          <p><span class="tag brand">${esc(r.id)}</span> <span class="tag ${r.status === 'fixed' ? 'ok' : 'warn'}">${r.status === 'fixed' ? '已修复' : '待处理'}</span></p>
          <p class="small muted">${esc(r.created_at)} · ${esc(r.category)} · ${esc(r.severity)}</p>
          <div class="explain"><strong>用户描述：</strong>${md(r.description)}</div>
          <p class="small muted" style="margin-top:10px">试卷：${esc(sc.paper_title)} · 第 ${sc.current_index}/${sc.question_count} 题 · 状态哈希 <code>${esc(sc.environment.state_hash)}</code></p>
          <div class="btn-row" style="margin-top:12px">
            <button class="btn btn-primary" id="rp-start">▶ 启动复现会话</button>
            <button class="btn" id="rp-issue">📤 自动提交 Issue</button>
            <button class="btn" id="rp-copy">复制正文</button>
            <button class="btn" id="rp-fix">标记已修复</button>
            <button class="btn" id="rp-export">导出 JSON</button>
          </div>
        </div>
        <div class="card" style="margin:0">
          <h3>冻结的考试现场</h3>
          <p class="small muted">计时冻结于 ${esc(sc.frozen_at)} · 剩余 <strong>${fmtTime(sc.remaining_seconds)}</strong> · 已答 ${Object.keys(answers).length} 题</p>
          ${q ? `<div class="q-meta"><span class="tag brand">${esc(q.code)}</span><span class="tag">${esc(q.qtype)}</span></div>
            <div style="font-weight:600">${md(q.stem)}</div>
            ${(q.options || []).map((o) => `<div class="opt ${String(answers[q.id] || '').includes(o.key) ? 'selected' : ''}">
              <input type="${q.qtype === '多选' ? 'checkbox' : 'radio'}" ${String(answers[q.id] || '').includes(o.key) ? 'checked' : ''} disabled>
              <span><strong>${esc(o.key)}.</strong> ${md(o.text)}</span></div>`).join('')}
            <div class="small muted">用户当时选择：${esc(answers[q.id] || '未作答')} · 正确答案：${esc(q.answer)}</div>` : '<p class="muted">快照中无当前题目</p>'}
        </div>
      </div>
      <div class="grid grid-2" style="margin-top:14px">
        <div class="card" style="margin:0">
          <h3>操作时间线（${sc.action_timeline.length}）</h3>
          <ul class="timeline">${sc.action_timeline.map((x) => `<li><code>${esc(x.elapsed_seconds != null ? fmtTime(x.elapsed_seconds) : x.t)}</code> ${esc(x.action)} ${x.question_id ? '· ' + esc(x.question_id) : ''} ${x.answer ? '→ ' + esc(x.answer) : ''}</li>`).join('') || '<li>无记录</li>'}</ul>
          <h3 style="margin-top:14px">环境</h3>
          <div class="small muted">视口 ${esc(sc.environment.viewport.w || '?')}×${esc(sc.environment.viewport.h || '?')} · ${esc(sc.environment.locale)} · ${esc(sc.environment.timezone)}<br>${esc(sc.environment.url)}</div>
        </div>
        <div class="card" style="margin:0">
          <h3>自动采集的异常</h3>
          <p class="small muted">控制台错误 ${sc.console_errors.length} 条 · 网络失败 ${sc.network_errors.length} 条</p>
          ${sc.console_errors.map((x) => `<div class="err-box">console: ${esc(x.message)}</div>`).join('')}
          ${sc.network_errors.map((x) => `<div class="err-box">network: ${esc(x.method)} ${esc(x.url)} → ${esc(x.error || x.status)}</div>`).join('')}
          ${!sc.console_errors.length && !sc.network_errors.length ? '<p class="muted small">未捕获到前端异常；可结合上方操作时间线与题目状态定位。</p>' : ''}
        </div>
      </div>`;
    $('rp-start').onclick = async () => {
      const a = await post('/api/error-reports/' + rid + '/replay', {});
      $('replay-modal').classList.add('hidden');
      toast('已从快照恢复答题会话，保留 ' + a.restored_answers + ' 题作答');
      await resumeAttempt(a.attempt_id);
    };
    $('rp-issue').onclick = () => submitIssue(rid, window.open('about:blank', '_blank'));
    $('rp-copy').onclick = () => copyIssue(rid);
    $('rp-fix').onclick = async () => {
      await post('/api/error-reports/' + rid + '/status', { status: 'fixed' });
      toast('已标记修复'); $('replay-modal').classList.add('hidden'); renderReports();
    };
    $('rp-export').onclick = () => {
      const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = rid + '.json'; a.click();
      URL.revokeObjectURL(a.href);
    };
    $('replay-modal').classList.remove('hidden');
  } catch (e) { toast('还原失败：' + e.message); }
}

// --------------------------------------------------------------------------- #
// 6. 本地与反馈
// --------------------------------------------------------------------------- #
async function renderFeedback() {
  $('view-feedback').innerHTML = `
    <div class="card">
      <h2>纯前端 · 全内置</h2>
      <p class="muted">整个系统只由 HTML / CSS / JavaScript 构成，无后端服务、无数据库服务器，可直接部署到任意静态托管（GitHub Pages、对象存储或本地静态服务器）。项目 <code>data/seed.json</code> 已内置 2026 初级会计考纲文字版、两本自编教材（约 9 万字）、31 个知识点与 98 道原创客观题；大纲检索、按掌握度组卷、错题专项循环、场景还原与 Issue 生成全部在浏览器内完成。</p>
      <div class="btn-row">
        <span class="tag ok">离线可用</span><span class="tag brand">IndexedDB + localStorage 缓存</span>
        <span class="tag">零后端 · 零第三方依赖</span>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h2>数据存储与缓存</h2><span class="tag brand">浏览器端数据库</span></div>
      <div id="fb-storage"><p class="muted">正在读取存储状态…</p></div>
      <div class="btn-row" style="margin-top:12px">
        <button class="btn" id="fb-storage-refresh">刷新存储状态</button>
        <button class="btn" id="fb-export">导出本地数据（JSON）</button>
        <button class="btn btn-danger" id="fb-reset">重置为内置数据</button>
      </div>
      <p class="small muted" style="margin-top:10px">浏览器 <strong>IndexedDB</strong> 为主数据库，<strong>localStorage</strong> 为同步缓存与降级回退；旧版缓存自动迁移。数据仅存当前浏览器设备，换设备可用 JSON 导出备份。</p>
    </div>
    <div class="card">
      <h2>靠 Issue 与反馈迭代</h2>
      <p class="muted">在模拟考试时点右上角「⚠️ 上报错误」填写一句描述，系统会冻结完整现场并自动创建带 <code>bug</code> 标签的 GitHub Issue（未配置 token 时生成预填发布页）；到「错误上报与还原」可还原当时界面、启动复现会话，或对任意上报重新提交 Issue / 复制正文。</p>
      <div class="btn-row">
        <button class="btn btn-primary" id="fb-issues">查看 Issue 列表</button>
        <button class="btn" id="fb-new-issue">提一个新 Issue</button>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h2>自动建单（可选，纯前端直连）</h2>
        <span id="fb-token-tag" class="tag ${S.issueAuto ? 'ok' : 'warn'}">${S.issueAuto ? '已启用自动建单' : '预填发布页模式'}</span></div>
      <p class="muted">学习、组卷、判分全程离线；仅在你提交错误上报时，浏览器才会用本机保存的 GitHub token 直连 GitHub API 创建 Issue（同样参考 <code>guilinzipai</code> 的最小权限做法）。未配置、token 失效或断网时自动降级为预填发布页，不影响上报保存。</p>
      <ol class="timeline" style="padding-left:18px">
        <li>GitHub → Settings → Developer settings → <strong>Fine-grained tokens</strong>，Repository access 只选 <code>singi2016cn/exam-master</code>，Permissions 只勾 <code>Issues: Read and write</code>，有效期建议 90 天。</li>
        <li>把 token 填在下方并保存，它只保存在当前浏览器的 IndexedDB / localStorage 中，不会写入仓库、不经过任何服务器。</li>
        <li>建议定期轮换，点「清除 token」即可随时停用自动建单。</li>
      </ol>
      <div class="form-row" style="margin-top:12px">
        <div><label>GitHub Fine-grained Token</label>
          <input id="fb-token" type="password" autocomplete="off" placeholder="github_pat_...（仅保存在本机浏览器）"></div>
      </div>
      <div class="btn-row" style="margin-top:10px">
        <button class="btn btn-primary" id="fb-token-save">保存 token</button>
        <button class="btn" id="fb-token-clear">清除 token</button>
      </div>
      <p class="small muted">仅当点击「上报错误」或「自动建 Issue」时，浏览器才会向 <code>api.github.com</code> 发一次创建 Issue 的请求；其余时间完全离线。</p>
    </div>`;
  $('fb-issues').onclick = () => window.open(S.issueUrl, '_blank');
  $('fb-new-issue').onclick = () => window.open(S.issueUrl + '/new/choose', '_blank');
  const fmtBytes = (n) => n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB'
    : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B';
  const loadStorage = async () => {
    try {
      const st = await api('/api/storage/status');
      const c = st.counts || {};
      const quota = st.quota ? ` · 浏览器已用 ${fmtBytes(st.quota.usage)} / 配额 ${fmtBytes(st.quota.quota)}` : '';
      $('fb-storage').innerHTML = `
        <div class="btn-row" style="margin-bottom:8px">
          <span class="tag ok">${esc(st.mode)}</span>
          ${st.primary === 'indexeddb' ? '<span class="tag">同步缓存已启用</span>' : ''}
        </div>
        <p class="small muted">存储位置：<code>${esc(st.database)}</code>${st.cache_key ? `；缓存键：<code>${esc(st.cache_key)}</code>` : ''}${quota}</p>
        <p class="small muted">当前数据：${c.exams || 0} 场考试 · ${c.knowledge_points || 0} 个知识点 · ${c.questions || 0} 道题 · ${c.attempts || 0} 次答题 · ${c.error_reports || 0} 条上报（${fmtBytes(st.size_bytes || 0)}${st.last_saved_at ? '，最后写入 ' + esc(st.last_saved_at) : ''}）</p>`;
    } catch (e) { $('fb-storage').innerHTML = `<p class="err-box">读取存储状态失败：${esc(e.message)}</p>`; }
  };
  $('fb-storage-refresh').onclick = loadStorage;
  $('fb-export').onclick = async () => {
    try {
      const d = await api('/api/data/export');
      const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'exam-master-backup-' + new Date().toISOString().slice(0, 10) + '.json';
      a.click(); URL.revokeObjectURL(a.href);
      toast('本地数据已导出');
    } catch (e) { toast('导出失败：' + e.message); }
  };
  $('fb-reset').onclick = async () => {
    if (!confirm('确定清空当前浏览器中的学习记录并恢复为内置 98 题初始数据吗？此操作不可撤销，建议先导出 JSON 备份。')) return;
    try {
      const d = await api('/api/data/reset', { method: 'POST', body: JSON.stringify({}) });
      toast('已重置为内置数据：' + d.exams + ' 场考试 / ' + d.questions + ' 道题');
      await bootstrap(); renderView(); loadStorage();
    } catch (e) { toast('重置失败：' + e.message); }
  };
  const syncTokenTag = () => {
    $('fb-token-tag').textContent = S.issueAuto ? '已启用自动建单' : '预填发布页模式';
    $('fb-token-tag').className = 'tag ' + (S.issueAuto ? 'ok' : 'warn');
    $('rm-send').textContent = S.issueAuto ? '提交上报并自动建 Issue' : '提交上报并打开发布页';
  };
  $('fb-token-save').onclick = async () => {
    const token = $('fb-token').value.trim();
    if (!token) return toast('请先填写 token');
    try {
      const d = await post('/api/settings', { token });
      S.issueAuto = !!d.issue_auto;
      $('fb-token').value = '';
      syncTokenTag();
      toast('token 已保存在本机浏览器，自动建单已启用');
    } catch (e) { toast('保存失败：' + e.message); }
  };
  $('fb-token-clear').onclick = async () => {
    try {
      const d = await post('/api/settings', { token: '' });
      S.issueAuto = !!d.issue_auto;
      $('fb-token').value = '';
      syncTokenTag();
      toast('已清除本机 token，恢复预填发布页模式');
    } catch (e) { toast('清除失败：' + e.message); }
  };
  await loadStorage();
}
init();
