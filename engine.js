/* 考试精通 · 浏览器端引擎（GitHub Pages 静态版）
 * 纯前端唯一业务引擎，API 路径沿用统一约定，便于测试与迁移。
 * 存储分层：IndexedDB 作为主数据库（容量大、异步事务、顺序写入），
 * localStorage 作为同步缓存与降级回退；旧版 localStorage 数据自动迁移到 IndexedDB。
 * 全内置、离线运行；错误上报可选配置本机浏览器 token 直连 GitHub API 自动建单，
 * 未配置时自动降级为预填发布页；token 仅存本机浏览器，绝不写入仓库。
 */
window.APP_VERSION = '1.0.1';

(function () {
  'use strict';
  const KEY = 'exam_master_local_v1';
  const TOKEN_KEY = 'exam_master_issue_token';
  const IDB_NAME = 'exam_master_db';
  const IDB_STORE = 'kv';
  const IDB_KEY = 'state';
  const ISSUE_REPO = 'singi2016cn/exam-master';
  const MAX_ISSUE_URL_LENGTH = 7000;
  const MASTERED_LEVEL = 5;
  const QTYPES = ['单选', '多选', '判断'];
  let DB = null;
  let initPromise = null;
  let STORE_MODE = 'localStorage';
  let CACHE_OK = true;
  let lastSavedAt = '';
  let lastSize = 0;
  let writeQueue = Promise.resolve();
  let memoryToken = '';

  function readToken() {
    try { return (localStorage.getItem(TOKEN_KEY) || memoryToken || '').trim(); }
    catch (_) { return memoryToken; }
  }
  function writeToken(value) {
    const token = String(value || '').trim();
    memoryToken = token;
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (_) { /* 浏览器禁用存储时仅保留内存态 */ }
    return token;
  }

  const nowIso = () => new Date().toISOString().slice(0, 19);
  const uid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const normAns = (a) => String(Array.isArray(a) ? a.join('') : (a || ''))
    .toUpperCase().replace(/[,，\s]/g, '').split('').sort().join('');

  // ------------------------------------------------------------------------- #
  // 存储层：IndexedDB 主库 + localStorage 缓存/降级
  // ------------------------------------------------------------------------- #
  function idbOpen() {
    return new Promise((resolve) => {
      const factory = typeof indexedDB === 'undefined' ? null : indexedDB;
      if (!factory) return resolve(null);
      let req;
      try { req = factory.open(IDB_NAME, 1); }
      catch (_) { return resolve(null); }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
  }

  async function idbGet() {
    const conn = await idbOpen();
    if (!conn) return null;
    return new Promise((resolve) => {
      let req;
      try {
        const tx = conn.transaction(IDB_STORE, 'readonly');
        req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      } catch (_) { conn.close(); return resolve(null); }
      req.onsuccess = () => { conn.close(); resolve(req.result || null); };
      req.onerror = () => { conn.close(); resolve(null); };
    });
  }

  async function idbSet(text) {
    const conn = await idbOpen();
    if (!conn) throw new Error('IndexedDB 不可用');
    return new Promise((resolve, reject) => {
      try {
        const tx = conn.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(text, IDB_KEY);
        tx.oncomplete = () => { conn.close(); resolve(); };
        tx.onerror = () => { conn.close(); reject(new Error('IndexedDB 写入失败')); };
        tx.onabort = () => { conn.close(); reject(new Error('IndexedDB 事务中止')); };
      } catch (e) { conn.close(); reject(e); }
    });
  }

  async function idbClear() {
    const conn = await idbOpen();
    if (!conn) return false;
    return new Promise((resolve) => {
      try {
        const tx = conn.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(IDB_KEY);
        tx.oncomplete = () => { conn.close(); resolve(true); };
        tx.onerror = () => { conn.close(); resolve(false); };
      } catch (_) { conn.close(); resolve(false); }
    });
  }

  function cacheRead() {
    try {
      const raw = localStorage.getItem(KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) { return null; }
  }

  function cacheWrite(text) {
    try { localStorage.setItem(KEY, text); CACHE_OK = true; }
    catch (_) { CACHE_OK = false; }  // 缓存超额时仍由 IndexedDB 主库保存
  }

  function save() {
    const text = JSON.stringify(DB);
    lastSavedAt = nowIso();
    lastSize = text.length;
    cacheWrite(text);  // 同步缓存，保证即时回显与降级可用
    if (STORE_MODE === 'indexeddb') {
      const snapshot = text;
      writeQueue = writeQueue.then(() => idbSet(snapshot)).catch(() => {
        STORE_MODE = 'localStorage';  // 主库异常时退回缓存模式
      });
    }
  }

  async function flushWrites() { await writeQueue; }

  async function storageStatus() {
    await flushWrites();
    let quota = null;
    try {
      if (navigator && navigator.storage && navigator.storage.estimate) {
        const e = await navigator.storage.estimate();
        quota = { usage: e.usage || 0, quota: e.quota || 0 };
      }
    } catch (_) {}
    return {
      mode: STORE_MODE === 'indexeddb' ? 'IndexedDB 主库 + localStorage 缓存'
        : (CACHE_OK ? 'localStorage 缓存（IndexedDB 不可用）' : '仅内存（浏览器禁止本地存储）'),
      primary: STORE_MODE,
      cache_ok: CACHE_OK,
      database: IDB_NAME + '/' + IDB_STORE,
      cache_key: KEY,
      size_bytes: lastSize,
      last_saved_at: lastSavedAt,
      quota,
      counts: {
        exams: DB.exams.length, questions: DB.questions.length,
        knowledge_points: DB.knowledge_points.length, papers: DB.papers.length,
        attempts: DB.attempts.length, error_reports: DB.error_reports.length,
      },
    };
  }

  async function resetData() {
    await flushWrites();
    const seed = await fetch('data/seed.json').then((r) => {
      if (!r.ok) throw new Error('无法加载 data/seed.json');
      return r.json();
    });
    DB = fromSeed(seed);
    try { localStorage.removeItem(KEY); } catch (_) {}
    await idbClear();
    save();
    await flushWrites();
    return { ok: true, exams: DB.exams.length, questions: DB.questions.length };
  }

  function fromSeed(seed) {
    const db = {
      exams: [], knowledge_points: [], questions: [], syllabi: [], papers: [],
      attempts: [], wrong_records: [], error_reports: [],
      syllabus_text: seed.syllabus_text || '',
    };
    for (const e of seed.exams || []) {
      const exam = {};
      for (const k of Object.keys(e)) {
        if (!['knowledge_points', 'questions', 'syllabus', 'papers'].includes(k)) exam[k] = e[k];
      }
      db.exams.push(exam);
      db.knowledge_points.push(...clone(e.knowledge_points || []));
      db.questions.push(...clone(e.questions || []));
      db.syllabi.push(clone(e.syllabus));
      db.papers.push(...clone(e.papers || []));
    }
    return db;
  }

  function init() {
    if (DB) return Promise.resolve(DB);
    if (!initPromise) {
      initPromise = (async () => {
        const seed = await fetch('data/seed.json').then((r) => {
          if (!r.ok) throw new Error('无法加载 data/seed.json');
          return r.json();
        });
        const conn = await idbOpen();
        if (conn) { conn.close(); STORE_MODE = 'indexeddb'; }
        const cached = cacheRead();
        let stored = null;
        const idbText = STORE_MODE === 'indexeddb' ? await idbGet() : null;
        if (idbText) {
          try { stored = JSON.parse(idbText); } catch (_) {}
        } else if (cached && cached.exams && cached.exams.length) {
          // 首次打开或 IndexedDB 为空：优先迁移旧版 localStorage 数据
          stored = cached;
        }
        DB = (stored && stored.exams && stored.exams.length) ? stored : fromSeed(seed);
        if (!DB.syllabus_text) DB.syllabus_text = seed.syllabus_text || '';
        save();
        await flushWrites();
        return DB;
      })();
    }
    return initPromise;
  }

  function fail(msg) { throw new Error(msg); }
  function requireExam(id) {
    const e = DB.exams.find((x) => x.id === id);
    if (!e) fail('考试不存在');
    return e;
  }
  function requirePaper(id) {
    const p = DB.papers.find((x) => x.id === id);
    if (!p) fail('试卷不存在');
    return p;
  }
  function requireAttempt(id) {
    const a = DB.attempts.find((x) => x.id === id);
    if (!a) fail('答题记录不存在');
    return a;
  }
  function requireReport(id) {
    const r = DB.error_reports.find((x) => x.id === id);
    if (!r) fail('错误上报不存在');
    return r;
  }
  // ------------------------------------------------------------------------- #
  // 大纲搜索与生成
  // ------------------------------------------------------------------------- #
  function searchSyllabus(body) {
    const query = String(body.query || '').trim();
    const extra = String(body.extra_text || '').trim();
    const sources = [], texts = [];
    if (extra) {
      sources.push({ title: '用户粘贴的本地资料', url: 'local://pasted', kind: '本地粘贴',
        chars: extra.length, status: 'ok', error: '', excerpt: extra.slice(0, 600) });
      texts.push(extra);
    }
    if (DB.syllabus_text) {
      sources.push({ title: '内置资料 · 2026 年度初级会计考试大纲（文字版）',
        url: 'builtin://2026-cj-syllabus.txt', kind: '内置资料', chars: DB.syllabus_text.length,
        status: 'ok', error: '', excerpt: DB.syllabus_text.slice(0, 600) });
      texts.push(DB.syllabus_text);
    }
    return { query, sources, text: texts.join('\n\n').slice(0, 40000),
      ok_count: sources.filter((s) => s.status === 'ok').length, offline: true };
  }

  function localSyllabusFromText(text, examName) {
    const modules = [], seen = new Set();
    let cur = null;
    for (const raw of String(text || '').split('\n')) {
      const s = raw.trim();
      const ch = s.match(/^(?:#+\s*)?(第[一二三四五六七八九十百]+[章节篇])\s*(.+)?$/);
      if (ch) {
        const title = (ch[1] + (ch[2] ? ' ' + ch[2].trim() : '')).trim();
        if (!seen.has(title)) { seen.add(title); cur = { name: title, level: '掌握', points: [] }; modules.push(cur); }
        continue;
      }
      if (cur) {
        const pt = s.match(/^(?:[-*·]|\d+[.、)）])\s*\[?(掌握|熟悉|了解)\]?\s*[:：]?\s*(.{2,40})$/);
        if (pt && !cur.points.some((p) => p.name === pt[2].trim())) {
          cur.points.push({ name: pt[2].trim(), level: pt[1] || '掌握' });
        }
      }
    }
    if (!modules.length) {
      modules.push(
        { name: '基础概念与体系', level: '熟悉', points: [
          { name: examName + '·基本概念与适用范围', level: '熟悉' },
          { name: examName + '·核心原则与框架', level: '掌握' }] },
        { name: '核心规则与计算', level: '掌握', points: [
          { name: examName + '·核心规则应用', level: '掌握' },
          { name: examName + '·典型计算与分录', level: '掌握' }] },
        { name: '易混易错与综合', level: '掌握', points: [
          { name: examName + '·易混辨析', level: '掌握' },
          { name: examName + '·综合案例分析', level: '掌握' }] },
      );
    }
    return { title: examName + ' · 自动生成考试大纲', modules, generated_by: 'local' };
  }

  function generateSyllabus(body) {
    const exam = requireExam(body.exam_id);
    const sourceText = String(body.source_text || '');
    const data = localSyllabusFromText(sourceText, exam.name);
    const by = 'local';
    const ts = nowIso(), sid = uid('syl-');
    const mdLines = ['# ' + data.title, '', '> 生成方式：内置离线规则引擎', ''];
    for (const m of data.modules) {
      mdLines.push('## ' + m.name + '【' + (m.level || '掌握') + '】');
      for (const p of (m.points || [])) mdLines.push('- [' + (p.level || '掌握') + '] ' + p.name);
      mdLines.push('');
    }
    const content = mdLines.join('\n');
    DB.syllabi.push({ id: sid, exam_id: exam.id, title: data.title, source: '内置资料检索',
      content, modules_json: data.modules, generated_by: by, created_at: ts });
    const existing = new Set(DB.knowledge_points.filter((k) => k.exam_id === exam.id).map((k) => k.name));
    let created = 0;
    for (const m of data.modules) {
      for (const p of (m.points || [])) {
        const name = String(p.name || '').trim();
        if (!name || existing.has(name)) continue;
        let code = 'K' + String(existing.size + created + 1).padStart(3, '0');
        while (DB.knowledge_points.some((k) => k.exam_id === exam.id && k.code === code)) {
          code = 'K' + String(Number(code.slice(1)) + 1).padStart(3, '0');
        }
        existing.add(name);
        DB.knowledge_points.push({
          id: exam.id + '-' + code, exam_id: exam.id, code, name, module: m.name,
          weight: Number(p.weight || 3), difficulty: 2, level: p.level || '掌握',
          mastery: 0, ease: 2.5, streak: 0, lapses: 0, reps: 0, due: '', last_result: '',
          created_at: ts,
        });
        created++;
      }
    }
    exam.updated_at = ts;
    save();
    return { id: sid, title: data.title, content, modules: data.modules,
      generated_by: by, new_points: created };
  }

  // ------------------------------------------------------------------------- #
  // 题目导入 / 生成 / 组卷
  // ------------------------------------------------------------------------- #
  function parseMdQuestions(text) {
    const items = [];
    let cur = null;
    for (const raw of String(text || '').split('\n')) {
      const s = raw.trim();
      if (!s) continue;
      const om = s.match(/^([A-D])[.、)]\s*(.+)$/);
      if (om && cur) cur.options.push({ key: om[1], text: om[2].trim() });
      else if (s.startsWith('答案')) {
        if (cur) { const am = s.match(/[：:]\s*([A-D]+)/); if (am) cur.answer = am[1]; }
      } else if (s.startsWith('解析')) {
        if (cur) cur.explanation = s.split('：', 1).slice(-1)[0].trim();
      } else if (s.startsWith('考点') || s.startsWith('知识点')) {
        if (cur) cur.kp_name = s.split('：', 1).slice(-1)[0].trim();
      } else if (cur && !cur.stem && !s.startsWith('###')) cur.stem = s;
      else if (s.startsWith('### ') || s.startsWith('---') || s.startsWith('# ')) {
        if (cur && cur.stem && cur.answer) items.push(cur);
        cur = { stem: '', options: [], answer: '', explanation: '', kp_name: s.replace(/^#+\s*/, '') || '导入考点' };
      }
    }
    if (cur && cur.stem && cur.answer) items.push(cur);
    return items;
  }

  function importQuestions(eid, body) {
    const exam = requireExam(eid);
    let items = body.questions;
    if (!items && typeof body.text === 'string' && body.text.trim().startsWith('[')) {
      try { items = JSON.parse(body.text); } catch (_) {}
    }
    if (!items) items = parseMdQuestions(body.text || '');
    if (!Array.isArray(items) || !items.length) {
      fail('未解析到题目。支持 JSON 数组或「题干 / A. / B. / 答案：/ 解析：」文本格式');
    }
    const ts = nowIso();
    let added = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const stem = String(item.stem || '').trim();
      const answer = String(item.answer || '').trim().toUpperCase();
      if (!stem || !answer) continue;
      let opts = item.options || [];
      if (!Array.isArray(opts)) opts = Object.keys(opts).map((k) => ({ key: k, text: opts[k] }));
      opts = opts.map((o, j) => ({ key: String(o.key || String.fromCharCode(65 + j)), text: String(o.text || '') }));
      const kpName = String(item.kp_name || item.module || '导入考点').trim();
      let kp = DB.knowledge_points.find((k) => k.exam_id === eid && k.name === kpName);
      if (!kp) {
        const count = DB.knowledge_points.filter((k) => k.exam_id === eid).length;
        const code = 'K' + String(count + 1).padStart(3, '0');
        kp = { id: eid + '-' + code, exam_id: eid, code, name: kpName, module: kpName,
          weight: 3, difficulty: 2, level: '掌握', mastery: 0, ease: 2.5, streak: 0,
          lapses: 0, reps: 0, due: '', last_result: '', created_at: ts };
        DB.knowledge_points.push(kp);
      }
      const qtype = String(item.qtype || (answer.length > 1 ? '多选' : '单选')).trim();
      DB.questions.push({ id: uid('q-'), exam_id: eid, code: 'IMP-' + String(i + 1).padStart(3, '0'),
        kp_id: kp.id, qtype, difficulty: Number(item.difficulty || 2), stem,
        options: opts, answer, explanation: String(item.explanation || ''),
        source: String(item.source || '用户导入'), score: qtype === '单选' || qtype === '多选' ? 2 : 1,
        created_at: ts });
      added++;
    }
    exam.updated_at = ts;
    save();
    return { imported: added };
  }

  function builtinQuestionPack(eid, body) {
    const exam = requireExam(eid);
    const kps = Object.fromEntries(DB.knowledge_points.filter((k) => k.exam_id === eid).map((k) => [k.id, k]));
    const qs = DB.questions.filter((q) => q.exam_id === eid);
    const kw = String(body.topic || '').trim();
    let matched, matchedKps = new Set();
    if (kw) {
      matchedKps = new Set(Object.keys(kps).filter((id) =>
        kps[id].name.includes(kw) || kps[id].module.includes(kw)));
      matched = qs.filter((q) => matchedKps.has(q.kp_id) || q.stem.includes(kw)
        || q.explanation.includes(kw) || q.source.includes(kw));
      if (!matched.length) fail('内置题库中未找到与「' + kw + '」相关的题目，可更换关键词或导入自有题目');
    } else {
      matched = qs.slice();
    }
    const qtype = String(body.qtype || '单选');
    if (QTYPES.includes(qtype)) {
      const typed = matched.filter((q) => q.qtype === qtype);
      if (typed.length) matched = typed;
    }
    const n = Math.max(1, Math.min(20, Number(body.count || 3)));
    matched.sort((a, b) => (kps[a.kp_id] || {}).mastery - (kps[b.kp_id] || {}).mastery
      || (kps[a.kp_id] || {}).reps - (kps[b.kp_id] || {}).reps
      || String(a.code).localeCompare(String(b.code)));
    const picked = matched.slice(0, n);
    const title = '内置精练 · ' + (kw || '薄弱考点') + '（' + picked.length + ' 题）';
    const pid = uid('paper-'), ts = nowIso();
    DB.papers.push({
      id: pid, exam_id: eid, title, kind: 'mock',
      total_score: picked.reduce((s, q) => s + Number(q.score || 2), 0),
      duration_min: exam.duration_min, questions: clone(picked),
      focus_kps: Array.from(new Set(picked.map((q) => q.kp_id))).sort(), created_at: ts,
    });
    save();
    return { paper_id: pid, title, question_count: picked.length,
      total_score: picked.reduce((s, q) => s + Number(q.score || 2), 0), topic: kw, mode: 'builtin' };
  }

  function generatePaper(eid, opts) {
    opts = opts || {};
    const exam = requireExam(eid);
    const kind = opts.kind || 'mock';
    const title = String(opts.title || '').trim() || (kind === 'wrong_focus' ? '错题知识点专项卷' : '自动模拟卷');
    const count = Math.max(1, Math.min(100, Number(opts.count || 20)));
    const qtypes = (opts.qtypes || []).filter((t) => QTYPES.includes(t));
    const useTypes = qtypes.length ? qtypes : QTYPES;
    const kpFilter = new Set(opts.kp_ids || []);
    const difficulty = Number(opts.difficulty || 0);
    const allQs = DB.questions.filter((q) => q.exam_id === eid);
    const kps = Object.fromEntries(DB.knowledge_points.filter((k) => k.exam_id === eid).map((k) => [k.id, k]));
    const wrongCounts = {}, unresolved = {};
    for (const w of DB.wrong_records.filter((x) => x.exam_id === eid)) {
      wrongCounts[w.kp_id] = (wrongCounts[w.kp_id] || 0) + 1;
      if (!w.resolved) unresolved[w.kp_id] = (unresolved[w.kp_id] || 0) + 1;
    }
    let targetKps = new Set(kpFilter);
    if (kind === 'wrong_focus' && !targetKps.size) {
      targetKps = new Set(Object.keys(unresolved).filter((k) => unresolved[k] > 0));
      if (!targetKps.size) targetKps = new Set(Object.keys(kps).filter((k) => kps[k].mastery < MASTERED_LEVEL));
      if (!targetKps.size) targetKps = new Set(Object.keys(kps));
    }
    let pool = allQs.filter((q) => useTypes.includes(q.qtype)
      && (!kpFilter.size || kpFilter.has(q.kp_id))
      && (kind !== 'wrong_focus' || !targetKps.size || targetKps.has(q.kp_id))
      && (!difficulty || Math.abs(q.difficulty - difficulty) <= 1));
    if (!pool.length) pool = allQs.filter((q) => !kpFilter.size || kpFilter.has(q.kp_id));
    if (!pool.length) fail('题库为空，请先导入题目或生成试题');
    const priority = (q) => {
      const k = kps[q.kp_id] || {};
      return -20 * (unresolved[q.kp_id] || 0) - 10 * (wrongCounts[q.kp_id] || 0)
        - (MASTERED_LEVEL - (k.mastery || 0)) * 3 + (k.reps || 0) * 0.2;
    };
    const byKp = {};
    for (const q of pool) (byKp[q.kp_id] = byKp[q.kp_id] || []).push(q);
    const keys = Object.keys(byKp).sort((a, b) => priority(byKp[a][0]) - priority(byKp[b][0]));
    const chosen = [], used = new Set();
    let idx = 0;
    while (chosen.length < count && idx < count * 4) {
      const kid = keys[idx % keys.length];
      const cand = (byKp[kid] || []).find((q) => !used.has(q.id) && useTypes.includes(q.qtype));
      if (cand) { chosen.push(cand); used.add(cand.id); }
      idx++;
    }
    if (chosen.length < count) {
      const rest = pool.filter((q) => !used.has(q.id)).sort((a, b) => priority(b) - priority(a));
      for (const q of rest.slice(0, count - chosen.length)) { chosen.push(q); used.add(q.id); }
    }
    chosen.sort((a, b) => QTYPES.indexOf(a.qtype) - QTYPES.indexOf(b.qtype)
      || a.kp_id.localeCompare(b.kp_id) || a.code.localeCompare(b.code));
    const pid = uid('paper-'), ts = nowIso();
    DB.papers.push({
      id: pid, exam_id: eid, title, kind,
      total_score: chosen.reduce((s, q) => s + Number(q.score || 2), 0),
      duration_min: exam.duration_min, questions: clone(chosen),
      focus_kps: kind === 'wrong_focus' ? Array.from(targetKps).sort() : Array.from(kpFilter).sort(),
      created_at: ts,
    });
    save();
    return { id: pid, exam_id: eid, title, kind, total_score: chosen.reduce((s, q) => s + Number(q.score || 2), 0),
      duration_min: exam.duration_min, question_count: chosen.length,
      focus_kps: kind === 'wrong_focus' ? Array.from(targetKps).sort() : [], created_at: ts };
  }

  // ------------------------------------------------------------------------- #
  // 答题、判分与掌握度
  // ------------------------------------------------------------------------- #
  function startAttempt(paperId, mode, sourceReportId) {
    const paper = requirePaper(paperId);
    const ts = nowIso();
    const deadline = new Date(Date.now() + paper.duration_min * 60000).toISOString().slice(0, 19);
    const att = {
      id: uid('att-'), exam_id: paper.exam_id, paper_id: paperId, status: 'in_progress',
      started_at: ts, submitted_at: '', deadline_at: deadline, duration_min: paper.duration_min,
      answers: {}, flagged: [], result: {},
      event_log: [{ t: ts, action: 'start', paper_id: paperId }],
      mode: mode || 'exam', source_report_id: sourceReportId || '', updated_at: ts,
    };
    DB.attempts.push(att);
    save();
    return { id: att.id, exam_id: att.exam_id, paper_id: paperId,
      started_at: ts, deadline_at: deadline, duration_min: paper.duration_min };
  }

  function getAttempt(aid) {
    const a = requireAttempt(aid);
    const paper = DB.papers.find((p) => p.id === a.paper_id) || {};
    const exam = DB.exams.find((e) => e.id === a.exam_id) || {};
    return Object.assign({}, a, { paper: clone(paper), exam: clone(exam) });
  }

  function updateMastery(kpId, correct, examId, attemptId, questionId, userAnswer, correctAnswer) {
    const kp = DB.knowledge_points.find((k) => k.id === kpId);
    if (!kp) return;
    const ts = nowIso();
    kp.reps = (kp.reps || 0) + 1;
    if (correct) {
      kp.mastery = Math.min(MASTERED_LEVEL, (kp.mastery || 0) + 1);
      kp.streak = (kp.streak || 0) + 1;
      if (kp.mastery >= MASTERED_LEVEL && kp.streak >= 2) {
        for (const w of DB.wrong_records) {
          if (w.exam_id === examId && w.kp_id === kpId && !w.resolved) w.resolved = 1;
        }
      }
    } else {
      kp.mastery = Math.max(0, (kp.mastery || 0) - ((kp.mastery || 0) >= 3 ? 2 : 1));
      kp.ease = Math.max(1.3, Math.round(((kp.ease || 2.5) - 0.2) * 100) / 100);
      kp.streak = 0;
      kp.lapses = (kp.lapses || 0) + 1;
      const existing = DB.wrong_records.find((w) => w.exam_id === examId && w.kp_id === kpId
        && w.question_id === questionId && !w.resolved);
      if (existing) {
        existing.count = (existing.count || 0) + 1;
        existing.user_answer = userAnswer;
        existing.last_wrong_at = ts;
        existing.attempt_id = attemptId;
      } else {
        DB.wrong_records.push({ id: uid('wrong-'), exam_id: examId, attempt_id: attemptId,
          question_id: questionId, kp_id: kpId, user_answer: userAnswer,
          correct_answer: correctAnswer, resolved: 0, count: 1, created_at: ts, last_wrong_at: ts });
      }
    }
    kp.last_result = correct ? '正确' : '错误';
  }

  function submitAttempt(aid) {
    const att = requireAttempt(aid);
    if (att.status === 'submitted') return att.result;
    const paper = requirePaper(att.paper_id);
    const exam = requireExam(att.exam_id);
    const answers = att.answers || {};
    let score = 0, full = 0;
    const details = [], wrongKps = new Set();
    for (const q of (paper.questions || [])) {
      const qscore = Number(q.score || 2);
      full += qscore;
      const ua = normAns(answers[q.id] || '');
      const ca = normAns(q.answer);
      let got = 0;
      if (ua && ua === ca) got = qscore;
      else if (exam.partial_multi && q.qtype === '多选' && ua
        && ua.split('').every((c) => ca.includes(c))) {
        got = Math.round(qscore * ua.length / Math.max(1, ca.length) * 100) / 100;
      }
      const correct = got >= qscore;
      score += got;
      updateMastery(q.kp_id, correct, att.exam_id, aid, q.id,
        String(answers[q.id] || ''), q.answer);
      if (!correct) wrongKps.add(q.kp_id);
      details.push({ question_id: q.id, code: q.code || '', kp_id: q.kp_id,
        qtype: q.qtype, stem: q.stem, options: q.options || [],
        user_answer: answers[q.id] || '', correct_answer: q.answer,
        explanation: q.explanation || '', source: q.source || '',
        score: qscore, got, correct });
    }
    const ts = nowIso();
    (att.event_log || []).push({ t: ts, action: 'submit' });
    att.status = 'submitted';
    att.submitted_at = ts;
    att.result = { score: Math.round(score * 100) / 100, full_score: full,
      pass_score: exam.pass_score, passed: score >= exam.pass_score,
      correct_count: details.filter((d) => d.correct).length, total_count: details.length,
      wrong_kps: Array.from(wrongKps).sort(), submitted_at: ts, details };
    att.updated_at = ts;
    save();
    return att.result;
  }

  function masteryStats(eid) {
    requireExam(eid);
    const kps = DB.knowledge_points.filter((k) => k.exam_id === eid).sort((a, b) => a.code.localeCompare(b.code));
    const wrongs = DB.wrong_records.filter((w) => w.exam_id === eid)
      .sort((a, b) => String(b.last_wrong_at).localeCompare(String(a.last_wrong_at)));
    const names = Object.fromEntries(kps.map((k) => [k.id, k.name]));
    for (const w of wrongs) w.kp_name = names[w.kp_id] || w.kp_id;
    for (const k of kps) {
      k.unresolved = wrongs.filter((w) => w.kp_id === k.id && !w.resolved).length;
      k.wrong_count = wrongs.filter((w) => w.kp_id === k.id).length;
      k.mastered = k.mastery >= MASTERED_LEVEL && k.streak >= 2 && k.unresolved === 0;
    }
    const remaining = kps.filter((k) => !k.mastered).length;
    return { exam_id: eid, total_points: kps.length, mastered_points: kps.length - remaining,
      remaining_points: remaining, all_mastered: kps.length > 0 && remaining === 0,
      avg_mastery: kps.length ? Math.round(kps.reduce((s, k) => s + (k.mastery || 0), 0) / kps.length * 100) / 100 : 0,
      unresolved_wrongs: wrongs.filter((w) => !w.resolved).length,
      attempts: DB.attempts.filter((a) => a.exam_id === eid && a.status === 'submitted').length,
      reports: DB.error_reports.filter((r) => r.exam_id === eid).length,
      knowledge_points: kps, wrong_records: wrongs };
  }

  // ------------------------------------------------------------------------- #
  // 错误上报与场景还原
  // ------------------------------------------------------------------------- #
  function restoreScene(rid) {
    const report = clone(requireReport(rid));
    const ctx = report.context || {};
    report.context = ctx;
    let paper = ctx.paper_snapshot || {};
    if (!paper.questions && ctx.paper_id) {
      const stored = DB.papers.find((x) => x.id === ctx.paper_id);
      if (stored) paper = { title: stored.title, questions: stored.questions || [] };
    }
    const questions = paper.questions || [];
    const qid = ctx.question_id || '';
    const current = questions.find((q) => q.id === qid) || null;
    return { report, scene: {
      exam_id: report.exam_id, attempt_id: ctx.attempt_id || '',
      paper_title: paper.title || ctx.paper_title || '', current_question: current,
      current_index: questions.findIndex((q) => q.id === qid) + 1,
      question_count: questions.length, answers: ctx.answers || {},
      flagged: ctx.flagged || [], remaining_seconds: ctx.remaining_seconds,
      elapsed_seconds: ctx.elapsed_seconds, frozen_at: ctx.client_ts || report.created_at,
      question_card: ctx.dom_snapshot || {}, action_timeline: ctx.action_log || [],
      console_errors: ctx.console_errors || [], network_errors: ctx.network_errors || [],
      environment: { url: ctx.url || '', viewport: ctx.viewport || {},
        user_agent: ctx.user_agent || '', locale: ctx.locale || '',
        timezone: ctx.timezone || '', app_version: ctx.app_version || '',
        state_hash: ctx.state_hash || '' },
    } };
  }

  function makeReplayAttempt(rid) {
    const data = restoreScene(rid);
    const ctx = data.report.context || {};
    if (!ctx.paper_id) fail('上报上下文缺少 paper_id，无法启动复现会话');
    const att = startAttempt(ctx.paper_id, 'replay', rid);
    const record = DB.attempts.find((a) => a.id === att.id);
    record.answers = clone(data.scene.answers || {});
    record.flagged = clone(data.scene.flagged || []);
    record.event_log = [{ t: data.scene.frozen_at, action: 'restored_from_report',
      report_id: rid, remaining_seconds: data.scene.remaining_seconds,
      current_question_id: ctx.question_id || '' }];
    save();
    return { attempt_id: att.id, paper_id: ctx.paper_id, report_id: rid,
      restored_answers: Object.keys(record.answers).length };
  }

  // ------------------------------------------------------------------------- #
  // GitHub Issue 预填（静态版不持有任何 token，自动降级为预填发布页）
  // ------------------------------------------------------------------------- #
  function issueBodyLines(r, sc, ctx, snapshotLimit, keepActions) {
    const q = sc.current_question || {};
    const sevMap = { normal: '一般', high: '影响作答', blocker: '无法继续' };
    const sev = sevMap[r.severity] || r.severity || '一般';
    const actions = ctx.action_log || [];
    const omitted = keepActions === null ? 0 : Math.max(0, actions.length - keepActions);
    const lines = [
      '## 问题描述',
      r.description || '（未填写，以下为系统自动收集的考试现场）',
      '',
      '| 字段 | 值 |',
      '| --- | --- |',
      '| 上报 ID | `' + r.id + '` |',
      '| 问题类型 | ' + (r.category || '其他') + ' |',
      '| 严重程度 | ' + sev + ' |',
      '| 发生时间 | ' + r.created_at + ' |',
      '| 试卷 | ' + (sc.paper_title || '-') + ' |',
      '| 当前题号 | ' + (q.code || '-') + '（第 ' + sc.current_index + '/' + sc.question_count + ' 题） |',
      '| 冻结时剩余 | ' + sc.remaining_seconds + ' 秒 |',
      '| 状态哈希 | `' + ((sc.environment || {}).state_hash || '') + '` |',
      '',
      '## 复现线索',
      '- 用户当时选择：`' + ((sc.answers || {})[q.id || ''] || '未作答') + '`；正确答案：`' + (q.answer || '-') + '`',
      '- 操作轨迹：' + actions.length + ' 条；控制台错误 ' + (sc.console_errors || []).length
        + ' 条；网络失败 ' + (sc.network_errors || []).length + ' 条',
      '- 视口：' + JSON.stringify((sc.environment || {}).viewport || {}) + '；时区：'
        + ((sc.environment || {}).timezone || ''),
    ];
    if ((sc.console_errors || []).length) {
      lines.push('', '### 控制台错误', '```',
        ...sc.console_errors.map((x) => String(x.message || '')), '```');
    }
    if ((sc.network_errors || []).length) {
      lines.push('', '### 网络失败', '```',
        ...sc.network_errors.map((x) => String(x.method || '') + ' ' + String(x.url || '')
          + ' ' + String(x.error || x.status || '')), '```');
    }
    if (omitted > 0) {
      lines.push('', '> 预填发布页受 URL 长度限制，操作轨迹仅保留最近 '
        + (actions.length - omitted) + ' 条（共 ' + actions.length + ' 条）；本地版自动建单会提交完整快照。');
    }
    lines.push('', '<!-- 以下内容由考试精通自动生成，可直接删除 -->', '');
    if (snapshotLimit > 0) {
      const slim = Object.assign({}, ctx);
      if (keepActions !== null) slim.action_log = keepActions > 0 ? actions.slice(-keepActions) : [];
      const snap = JSON.stringify(slim, null, 2).slice(0, snapshotLimit);
      lines.push('<details>', '<summary>完整上下文快照（用于还原考试现场）</summary>', '',
        '```json', snap, '```', '', '</details>', '');
    }
    lines.push('> 可在本地版「错误上报与还原」中按上报 ID 还原现场、启动复现会话。');
    return { lines, omitted };
  }

  function issueNewUrl(title, body) {
    return 'https://github.com/' + ISSUE_REPO + '/issues/new?title=' + encodeURIComponent(title)
      + '&body=' + encodeURIComponent(body) + '&labels=bug';
  }

  function buildIssue(rid) {
    const data = restoreScene(rid);
    const r = Object.assign({}, data.report, { context: data.report.context || {} });
    const sc = data.scene;
    const ctx = r.context;
    const title = '[' + (r.category || '其他') + '] '
      + ((r.description || '考试现场问题').split('\n')[0].slice(0, 80));
    const full = issueBodyLines(r, sc, ctx, 28000, null);
    const body = full.lines.join('\n');
    let chosen = null;
    for (const [snapshotLimit, keepActions] of [[28000, null], [12000, 30], [6000, 10], [0, 0]]) {
      const part = issueBodyLines(r, sc, ctx, snapshotLimit, keepActions);
      const url = issueNewUrl(title, part.lines.join('\n'));
      chosen = { url, truncated: part.omitted > 0 || snapshotLimit < 28000,
        omitted_actions: part.omitted };
      if (url.length <= MAX_ISSUE_URL_LENGTH) break;
    }
    return { title, body, url: chosen.url, truncated: chosen.truncated,
      omitted_actions: chosen.omitted_actions, labels: ['bug'], report_id: rid };
  }

  async function submitIssueDirect(rid, draft, token) {
    const result = Object.assign({}, draft, { mode: 'prefill', number: null, reason: '' });
    if (!token) {
      result.reason = '未配置本机浏览器 GitHub token，已生成预填发布页；点「Submit new issue」即可提交';
      return result;
    }
    let resp;
    try {
      resp = await fetch('https://api.github.com/repos/' + ISSUE_REPO + '/issues', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ title: draft.title, body: draft.body, labels: ['bug'] }),
      });
    } catch (e) {
      result.reason = '自动建单失败：' + String(e);
      return result;
    }
    let data = {};
    try { data = await resp.json(); } catch (_) {}
    if (!resp.ok || !data.html_url) {
      result.reason = 'GitHub API 返回 ' + resp.status + (data.message ? '：' + data.message : '');
      return result;
    }
    const report = DB.error_reports.find((x) => x.id === rid);
    if (report) { report.issue_url = data.html_url; report.updated_at = nowIso(); save(); }
    return Object.assign({}, result, { mode: 'created', html_url: data.html_url,
      number: typeof data.number === 'number' ? data.number : null, reason: '' });
  }

  // ------------------------------------------------------------------------- #
  // 路由分发
  // ------------------------------------------------------------------------- #
  async function localApi(path, opts) {
    await init();
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : {};
    const u = new URL(path, 'http://local');
    const p = u.pathname;

    if (method === 'GET' && p === '/api/bootstrap') {
      const exams = DB.exams.map((e) => ({
        ...e,
        question_count: DB.questions.filter((q) => q.exam_id === e.id).length,
        kp_count: DB.knowledge_points.filter((k) => k.exam_id === e.id).length,
        paper_count: DB.papers.filter((x) => x.exam_id === e.id).length,
      }));
      return { exams, new_reports: DB.error_reports.filter((r) => r.status === 'new').length,
        offline: true, issue_auto: !!readToken(), version: window.APP_VERSION || '1.0.0',
        issue_url: 'https://github.com/' + ISSUE_REPO + '/issues' };
    }
    if (method === 'GET' && p === '/api/exams') return localApi('/api/bootstrap', opts);
    if (method === 'POST' && p === '/api/exams') {
      const name = String(body.name || '').trim();
      if (!name) fail('考试名称不能为空');
      const id = uid('exam-'), ts = nowIso();
      DB.exams.push({ id, name, subject: String(body.subject || name).trim(),
        description: String(body.description || '').trim(),
        duration_min: Math.max(1, Math.min(300, Number(body.duration_min || 60))),
        pass_score: Math.max(1, Math.min(100, Number(body.pass_score || 60))),
        partial_multi: body.partial_multi ? 1 : 0,
        source_urls: body.source_urls || [], source_notes: String(body.source_notes || '').trim(),
        created_at: ts, updated_at: ts });
      save();
      return { id, name, created_at: ts };
    }
    let m = p.match(/^\/api\/exams\/([^/]+)\/?$/);
    if (m && method === 'GET') {
      const eid = decodeURIComponent(m[1]);
      const exam = requireExam(eid);
      const syllabi = DB.syllabi.filter((s) => s.exam_id === eid)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const papers = DB.papers.filter((x) => x.exam_id === eid)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .map((x) => ({ id: x.id, title: x.title, kind: x.kind, total_score: x.total_score,
          duration_min: x.duration_min, question_count: (x.questions || []).length,
          focus_kps: x.focus_kps || [], created_at: x.created_at }));
      const attempts = DB.attempts.filter((a) => a.exam_id === eid)
        .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at))).slice(0, 20)
        .map((a) => ({ id: a.id, paper_id: a.paper_id, status: a.status,
          started_at: a.started_at, submitted_at: a.submitted_at, mode: a.mode,
          source_report_id: a.source_report_id, score: a.result && a.result.score,
          passed: a.result && a.result.passed }));
      return { ...exam, syllabi, papers, attempts };
    }
    if (method === 'POST' && p === '/api/syllabus/search') return searchSyllabus(body);
    if (method === 'POST' && p === '/api/syllabus/generate') return generateSyllabus(body);
    m = p.match(/^\/api\/exams\/([^/]+)\/questions\/(import|generate)$/);
    if (m && method === 'POST') {
      const eid = decodeURIComponent(m[1]);
      return m[2] === 'import' ? importQuestions(eid, body) : builtinQuestionPack(eid, body);
    }
    m = p.match(/^\/api\/exams\/([^/]+)\/papers\/generate$/);
    if (m && method === 'POST') return generatePaper(decodeURIComponent(m[1]), body);
    m = p.match(/^\/api\/exams\/([^/]+)\/mastery$/);
    if (m && method === 'GET') return masteryStats(decodeURIComponent(m[1]));
    m = p.match(/^\/api\/papers\/([^/]+)\/attempts$/);
    if (m && method === 'POST') {
      return startAttempt(decodeURIComponent(m[1]), body.mode || 'exam', body.source_report_id || '');
    }
    m = p.match(/^\/api\/attempts\/([^/]+)\/?$/);
    if (m && method === 'GET') return getAttempt(decodeURIComponent(m[1]));
    m = p.match(/^\/api\/attempts\/([^/]+)\/(answer|event|flag|submit)$/);
    if (m && method === 'POST') {
      const att = requireAttempt(decodeURIComponent(m[1]));
      const action = m[2];
      if (action === 'submit') return submitAttempt(att.id);
      if (att.status !== 'in_progress') fail('该次考试已交卷');
      if (action === 'answer') {
        att.answers[body.question_id] = body.answer;
        (att.event_log = att.event_log || []).push(Object.assign({}, body.event || {},
          { t: nowIso(), action: 'answer', question_id: body.question_id, answer: body.answer }));
        return { ok: true, answers: att.answers };
      }
      if (action === 'event') {
        (att.event_log = att.event_log || []).push(Object.assign({}, body.event || {},
          { t: (body.event && body.event.t) || nowIso() }));
        return { ok: true };
      }
      if (action === 'flag') {
        const set = new Set(att.flagged || []);
        if (body.flagged) set.add(body.question_id); else set.delete(body.question_id);
        att.flagged = Array.from(set).sort();
        return { ok: true, flagged: att.flagged };
      }
    }
    if (p === '/api/error-reports' && method === 'POST') {
      const ctx = body.context || {};
      const rid = uid('err-'), ts = nowIso();
      DB.error_reports.push({ id: rid, exam_id: body.exam_id || '',
        attempt_id: ctx.attempt_id || body.attempt_id || '', question_id: ctx.question_id || body.question_id || '',
        category: body.category || '其他', description: body.description || '',
        severity: body.severity || 'normal', status: 'new', context: ctx,
        created_at: ts, updated_at: ts });
      save();
      return { id: rid, created_at: ts, status: 'new' };
    }
    if (p === '/api/error-reports' && method === 'GET') {
      const eid = u.searchParams.get('exam_id'), status = u.searchParams.get('status');
      const rows = DB.error_reports
        .filter((r) => (!eid || r.exam_id === eid) && (!status || r.status === status))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 100)
        .map((r) => {
          const ctx = r.context || {};
          return { ...r, context: undefined, summary: {
            paper_title: ((ctx.paper_snapshot || {}).title || ''),
            question_code: ((ctx.current_question || {}).code || ''),
            remaining_seconds: ctx.remaining_seconds,
            console_errors: (ctx.console_errors || []).length,
            network_errors: (ctx.network_errors || []).length,
            actions: (ctx.action_log || []).length,
          } };
        });
      return { reports: rows };
    }
    m = p.match(/^\/api\/error-reports\/([^/]+)(?:\/(replay|status|issue|issue\/submit))?$/);
    if (m) {
      const rid = decodeURIComponent(m[1]), sub = m[2];
      if (method === 'GET' && !sub) return restoreScene(rid);
      if (method === 'GET' && sub === 'issue') return buildIssue(rid);
      if (method === 'POST' && sub === 'issue/submit') {
        return submitIssueDirect(rid, buildIssue(rid), readToken());
      }
      if (method === 'POST' && sub === 'replay') return makeReplayAttempt(rid);
      if (method === 'POST' && sub === 'status') {
        const r = requireReport(rid);
        r.status = String(body.status || 'fixed');
        r.updated_at = nowIso();
        save();
        return { ok: true };
      }
    }
    if (p === '/api/data/export' && method === 'GET') {
      return { version: 1, exported_at: nowIso(),
        exams: clone(DB.exams), syllabi: clone(DB.syllabi),
        knowledge_points: clone(DB.knowledge_points), questions: clone(DB.questions),
        papers: clone(DB.papers), attempts: clone(DB.attempts),
        wrong_records: clone(DB.wrong_records), error_reports: clone(DB.error_reports) };
    }
    if (p === '/api/storage/status' && method === 'GET') return storageStatus();
    if (p === '/api/data/reset' && method === 'POST') return resetData();
    if (p === '/api/settings' && method === 'GET') {
      return { has_token: !!readToken(), issue_auto: !!readToken() };
    }
    if (p === '/api/settings' && method === 'POST') {
      writeToken(body.token);
      return { has_token: !!readToken(), issue_auto: !!readToken() };
    }
    fail('接口不存在: ' + method + ' ' + p);
  }

  window.LOCAL_API = localApi;
  // 页面加载后更新侧边栏提示
  document.addEventListener('DOMContentLoaded', () => {
    const hint = document.querySelector('.sidebar-foot .hint');
    if (hint) hint.textContent = '数据保存在浏览器本地';
  });
})();
