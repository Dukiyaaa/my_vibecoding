// ==UserScript==
// @name         AutoDL 克隆实例抢卡（监控主机表）
// @namespace    autodl-clone-grab
// @version      1.0.0
// @description  面板里下拉选择目标卡型，脚本盯它的余量（后台接口），变成非 0 就自动勾选并让页面重拉主机表，再抢卡；抢到发邮件，实例就绪后再补发含 SSH 登录指令的邮件
// @match        https://www.autodl.com/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(() => {
  'use strict';

  // ===== 默认配置：在页面右上角面板里改，改完自动存 localStorage，刷新不丢 =====
  const DEFAULTS = {
    autoSubmit:   true,  // 发现闲卡就点“创建并开机”
    autoReload:   false, // 接口发现闲卡但表格没更新时自动刷新页面
    notifyOn:     true,  // 浏览器通知
    mailNotify:   true,  // 发现/抢到时通过本地邮件桥发邮件
    targetModels: [],    // 目标卡型（下拉单选，内部存成数组）；空 = 跟随页面勾选
    minIdle:      1,     // 至少几张空闲卡
    maxPrice:     0,     // 最高单卡价格 ¥/时，0 = 不限
    pollMs:       4000   // 扫描间隔
  };
  const CFG_KEY = 'autodl-clone-grab:cfg';
  const PENDING_KEY = 'autodl-clone-grab:pending';
  const API_REGION_GPU = 'https://www.autodl.com/api/v1/machine/region/gpu_type';
  const REGION_ALL = ['nm-B1', 'nm-B2', 'cq-A1', 'west-B', 'west-C', 'bj-B1', 'bj-C1', 'beijing-A', 'beijing-B', 'beijing-C', 'beijing-D', 'beijing-E', 'foshan-A', 'neimeng-A', 'neimeng-C', 'neimeng-D', 'yz-A1', 'nm-A1', 'gd-A1'];

  const log = (...a) => console.log('%c[抢卡]', 'color:#f60;font-weight:bold', ...a);
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function loadCfg() {
    let c;
    try { c = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(CFG_KEY) || '{}')); }
    catch (e) { c = Object.assign({}, DEFAULTS); }
    if (!Array.isArray(c.targetModels)) c.targetModels = c.targetModel ? [String(c.targetModel)] : [];
    if (c.targetModels.length > 1) c.targetModels = c.targetModels.slice(0, 1); // 现在是单选下拉
    delete c.targetModel;
    return c;
  }
  const saveCfg = () => { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {} };
  const MAIL_BRIDGE_URL = 'http://127.0.0.1:8765/send';
  let cfg = loadCfg();
  const loggedOnce = new Map();
  function logOnce(key, ...a) {
    if (Date.now() - (loggedOnce.get(key) || 0) < 60000) return;
    loggedOnce.set(key, Date.now());
    log(...a);
  }

  // ===== 0. 状态 =====
  let tableFp = '', tableChangedAt = 0, probeStart = Date.now();
  let pageReqCount = 0, lastPageReqAt = 0, staticWarned = false;
  let lastDiagAt = 0, emptyWarned = false, lastModelsKey = '', missingLogged = false;
  let modelIdle = {}, modelTicks = 0, authToken = '', lastRaw = '';
  const notifiedAt = new Map(); // 主机 -> 上次通知时间

  // ===== 1. document-start 就挂钩子：抓页面自己的请求（拿 region 和 Authorization，用来查“型号余量”） =====
  let api = null; // {url, method, headers, body}
  const origFetch = window.fetch;

  function headerValue(h, name) {
    if (!h) return '';
    if (typeof h.get === 'function') return h.get(name) || '';
    for (const k in h) if (String(k).toLowerCase() === name.toLowerCase()) return h[k] || '';
    return '';
  }

  window.fetch = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const auth = headerValue(init && init.headers, 'authorization');
      if (auth) authToken = auth;
      if (/machine\/list/.test(url)) {
        api = { url, method: (init && init.method) || 'POST', headers: (init && init.headers) || {}, body: (init && init.body) || null };
        pageReqCount++; lastPageReqAt = Date.now();
      }
      const ret = origFetch.apply(this, arguments);
      if (/api\/v1\/.*(instance|machine)/i.test(url)) {
        ret.then(r => r.clone().json().then(j => rememberResponse(url, j)).catch(() => {})).catch(() => {});
      }
      return ret;
    } catch (e) {}
    return origFetch.apply(this, arguments);
  };

  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open, origSend = XHR.send, origSetHeader = XHR.setRequestHeader;
  XHR.open = function (m, u) { this.__m = m; this.__u = u; this.__h = {}; return origOpen.apply(this, arguments); };
  XHR.setRequestHeader = function (k, v) {
    try { this.__h[k] = v; if (String(k).toLowerCase() === 'authorization') authToken = v; } catch (e) {}
    return origSetHeader.apply(this, arguments);
  };
  XHR.send = function (body) {
    try {
      if (/machine\/list/.test(this.__u || '')) {
        this.addEventListener('load', () => {
          try { api = { url: this.__u, method: this.__m || 'POST', headers: this.__h || {}, body }; } catch (e) {}
          pageReqCount++; lastPageReqAt = Date.now();
        });
      }
      if (/api\/v1\/.*(instance|machine)/i.test(this.__u || '')) {
        this.addEventListener('load', () => {
          try { rememberResponse(this.__u, JSON.parse(this.responseText)); } catch (e) {}
        });
      }
    } catch (e) {}
    return origSend.apply(this, arguments);
  };

  // ===== 2. 工具 =====
  let locked = false, ticks = 0, lastReload = 0, armedAt = 0, nudgedAt = 0, apiCooldownUntil = 0, badge = null, timer = null;
  let pending = null, respLog = [], sshMailSent = false, sshBtnClicked = 0, watchSince = 0;

  const setBadge = text => { if (badge) badge.textContent = '[抢卡] ' + text; };
  const notify = msg => {
    log(msg);
    try { if (cfg.notifyOn && window.Notification && Notification.permission === 'granted') new Notification('AutoDL 抢卡', { body: msg }); } catch (e) {}
  };
  // 同一主机 5 分钟内只提醒一次（卡消失再出现时还能再提醒）
  function notifyOnce(host, msg) {
    const last = notifiedAt.get(host) || 0;
    if (Date.now() - last < 5 * 60000) return false;
    notifiedAt.set(host, Date.now());
    notify(msg);
    return true;
  }

  // 给本机邮件桥发一封（先运行 python3 autodl-mail-bridge.py）；no-cors 发送，读不到响应也不影响抢卡
  function sendMail(subject, text) {
    if (!cfg.mailNotify) return;
    try {
      fetch(MAIL_BRIDGE_URL, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ subject, text })
      }).then(() => log('邮件请求已交给本地桥')).catch(e => log('邮件桥没响应（先运行 python3 autodl-mail-bridge.py）', e));
    } catch (e) { log('邮件桥不可用（先运行 python3 autodl-mail-bridge.py）', e); }
  }
  const visible = el => !!el && el.getBoundingClientRect().width > 0;
  const secs = ms => Math.round(ms / 1000);
  const norm = s => String(s || '').replace(/\s+/g, '').toLowerCase();
  const modelName = t => norm(String(t || '').replace(/[（(][^）)]*[）)]/g, ''));

  // 主机行 = 带单选框的数据行。Element UI 的表头和表体是两个独立 <table>，
  // 所以不能靠“表头文字在同一个 table 里”来找行。
  function hostRows() {
    const rows = [];
    for (const tr of document.querySelectorAll('tr')) {
      if (!tr.offsetParent || tr.closest('.el-table__fixed, .el-table__fixed-right')) continue;
      if (!tr.cells || tr.cells.length < 4) continue;
      if (!tr.cells[0].querySelector('input[type=radio], input[type=checkbox]')) continue;
      rows.push(tr);
    }
    if (rows.length) return rows;
    // 兜底：没有单选框的表格，用“某格是 空闲/总数 格式”的行
    for (const tr of document.querySelectorAll('tr')) {
      if (!tr.offsetParent || tr.closest('.el-table__fixed, .el-table__fixed-right')) continue;
      if (!tr.cells || tr.cells.length < 4) continue;
      if ([...tr.cells].some(td => /(\d+)\s*[\/／]\s*(\d+)/.test(td.innerText || ''))) rows.push(tr);
    }
    return rows;
  }

  // 行内任意单元格出现 “空闲/总数”（0 / 8、1/8、已售罄 0 / 8 都算），第一个数字是空闲卡数；
  // 紧挨着它的前一列是“算力型号/显存”
  function idleOf(tr) {
    const cells = [...tr.cells].map(td => td.innerText.trim());
    for (let i = 0; i < cells.length; i++) {
      const m = cells[i].match(/(\d+)\s*[\/／]\s*(\d+)/);
      if (m) return {
        idle: parseInt(m[1], 10),
        host: cells.find(c => /^\d+\s*机$/.test(c)) || cells[1] || cells[0] || '',
        modelCell: i > 0 ? cells[i - 1] : '',
        cellText: cells[i]
      };
    }
    return null;
  }

  // 目标卡型匹配：勾了多个就任一命中即可；去掉空格比包含，且目标后面不能紧跟字母（防 “RTX 5090” 吃掉 “RTX 5090D”）
  function modelMatches(cellText) {
    const targets = cfg.targetModels;
    if (!targets.length) return true;
    const s = norm(cellText);
    return targets.some(t => {
      const n = norm(t);
      const i = s.indexOf(n);
      return i >= 0 && !/[a-z]/.test(s[i + n.length] || '');
    });
  }

  // 价格单元格里第一个 “¥x.xx/时” 是现价（后面划掉的是原价）
  function priceOf(tr) {
    for (const td of tr.cells) {
      const m = (td.innerText || '').match(/¥\s*([\d.]+)\s*\/\s*时/);
      if (m) return parseFloat(m[1]);
    }
    return null;
  }

  // 页面“GPU 型号”那一排勾选框（带 N/M 数量的那些 + “全部”），排除面板自己的勾选框
  function modelCheckboxes() {
    const out = [];
    for (const input of document.querySelectorAll('input[type=checkbox]')) {
      if (input.closest('#autodl-grab-panel')) continue;
      const lab = input.closest('label') || input.parentElement;
      const text = ((lab && lab.innerText) || '').trim();
      if (!text) continue;
      if (text === '全部' || /[（(]\s*\d+\s*\/\s*\d+\s*[）)]/.test(text)) out.push({ input, text });
    }
    return out;
  }

  // 型号余量查表：normName -> 空闲数
  function lookupIdle(name) {
    const n = norm(name);
    if (n in modelIdle) return modelIdle[n];
    const keys = Object.keys(modelIdle).filter(k => k.includes(n));
    return keys.length ? Math.max(...keys.map(k => modelIdle[k])) : null;
  }

  // 按要盯的型号去勾页面勾选框：勾上这些，取消其它（含“全部”）。armed 为空时不动页面。
  function applyModelFilter(armed) {
    if (!armed.length) return;
    const want = new Set(armed.map(norm));
    let changed = 0;
    for (const { input, text } of modelCheckboxes()) {
      const name = modelName(text);
      const w = name !== '全部' && want.has(name);
      if (input.checked !== w) { input.click(); changed++; }
    }
    if (changed) { armedAt = Date.now(); log('已按目标卡型勾选：' + armed.join(', ')); }
  }

  function selectRow(tr) {
    const radio = tr.cells[0].querySelector('input[type=radio]') || tr.querySelector('input[type=radio]');
    if (!radio) { tr.cells[0].click(); return true; }
    if (radio.disabled) radio.disabled = false; // 售罄行的 radio 是禁用的
    radio.click();
    return radio.checked;
  }

  // 余量已经有了但页面表格还是旧的：把目标型号取消再勾回来，让页面自己重拉主机表（比整页刷新温和）
  function nudgeRefresh() {
    if (Date.now() - nudgedAt < 15000) return;
    const target = cfg.targetModels[0];
    const box = modelCheckboxes().find(b => modelName(b.text) === norm(target));
    if (!box) return;
    nudgedAt = Date.now();
    log('余量 > 0 但表格没更新，重新勾选型号让页面重拉主机表');
    box.input.click();
    setTimeout(() => {
      const again = modelCheckboxes().find(b => modelName(b.text) === norm(target));
      if (again && !again.input.checked) again.input.click();
    }, 300);
  }

  const clickCreate = () => [...document.querySelectorAll('button')]
    .find(b => /创建并开机/.test(b.innerText || '') && !b.disabled) || null;

  function dialogConfirm() {
    const dlg = [...document.querySelectorAll('.el-dialog, .el-message-box, [role=dialog]')].find(visible);
    if (!dlg) return false;
    const btn = [...dlg.querySelectorAll('button')].find(b => /^(确定|确认|立即创建|创建)$/.test((b.innerText || '').trim()));
    if (!btn) return false;
    btn.click(); log('已确认弹窗');
    return true;
  }

  // 识别不到空闲行时把现场打到控制台（30s 内只打一次；面板按钮可强制）
  function dumpTable(why, force) {
    const now = Date.now();
    if (!force && now - lastDiagAt < 30000) return;
    lastDiagAt = now;
    const rows = hostRows();
    log('诊断[' + why + '] 主机行数', rows.length, '| 页面 table 数', document.querySelectorAll('table').length);
    rows.slice(0, 8).forEach((tr, i) => log('  行' + i + ':', [...tr.cells].map(td => td.innerText.trim()).join(' | ')));
    if (rows[0]) log('  行0 HTML:', rows[0].outerHTML.slice(0, 1200));
    log('  接口：' + (api ? api.url : '未捕获') + ' | 地区=' + JSON.stringify(capturedRegions()) + ' | token=' + (authToken ? '有' : '无'));
    if (lastRaw) log('  余量接口原始响应:', lastRaw);
    log('  实例响应：' + (respLog.length ? respLog.map(r => String(r.url).split('?')[0]).join(' ; ') : '无'));
  }

  async function grab(row) {
    locked = true;
    log('发现空闲主机', row.host, row.cellText, '价格 ¥' + row.price + '/时');
    if (!selectRow(row.tr)) { log('主机没选中，放弃本次'); locked = false; return; }
    log('已选中主机', row.host);
    await sleep(800);
    if (!cfg.autoSubmit) {
      setBadge('已选中 ' + row.host + '，请手动创建');
      if (notifyOnce(row.host, '发现空闲主机 ' + row.host + '（' + row.cellText + '）')) {
        sendMail('AutoDL 发现闲卡：' + row.host, '主机：' + row.host + '\n空闲：' + row.cellText + '\n价格：¥' + row.price + '/时\n页面：' + location.href);
      }
      return;
    }
    const btn = clickCreate();
    if (!btn) { log('没有可点的“创建并开机”按钮'); setBadge('已选中，但按钮不可用'); return; }
    btn.click();
    await sleep(1500);
    dialogConfirm();
    pending = { at: Date.now(), host: row.host, price: row.price, cellText: row.cellText };
    savePending();
    notify('已提交创建：' + row.host + '（' + row.cellText + '）');
    setBadge('已提交 ' + row.host + '，等待实例就绪后补发 SSH');
    sendMail('AutoDL 抢卡成功：' + row.host,
      '已提交创建\n主机：' + row.host + '\n空闲：' + row.cellText + '\n价格：¥' + row.price + '/时\n页面：' + location.href + '\n时间：' + new Date().toLocaleString() + '\n\n实例就绪后会再发一封带 SSH 登录指令的邮件。');
  }

  // ===== 3. 型号余量：重放页面自己的筛选（地区）去查 machine/region/gpu_type =====
  // 这就是“GPU 型号”后面 (空闲/总数) 那个数字的来源
  function capturedRegions() {
    if (!api) return null;
    try {
      const b = JSON.parse(api.body || '{}');
      if (Array.isArray(b.region_sign_list) && b.region_sign_list.length) return b.region_sign_list;
    } catch (e) {}
    try {
      const q = new URL(api.url, location.href).searchParams.get('region_sign_list');
      if (q) { try { const a = JSON.parse(q); if (Array.isArray(a) && a.length) return a; } catch (e) { return q.split(','); } }
    } catch (e) {}
    return null;
  }

  function modelIdleMap(j) {
    const map = {};
    const walk = n => {
      if (!n || typeof n !== 'object') return;
      for (const [k, v] of Object.entries(n)) {
        if (typeof k === 'string' && v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [fk, fv] of Object.entries(v)) {
            if (/idle|free/i.test(fk) && typeof fv === 'number') {
              const key = norm(k);
              if (!(key in map) || fv > map[key]) map[key] = fv;
            }
          }
        }
        walk(v);
      }
    };
    walk(j.data || j);
    return map;
  }

  function modelIdleByApi() {
    if (!api || !cfg.targetModels.length) return Promise.resolve(null);
    if (!authToken) { logOnce('noauth', '余量查询不可用：没抓到 Authorization（只能看表格）'); return Promise.resolve(null); }
    const regions = capturedRegions();
    if (!regions) logOnce('noregion', '没从页面请求里抓到地区参数，余量改成按全地区口径查');
    return origFetch(API_REGION_GPU, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': authToken },
      body: JSON.stringify({ region_sign_list: regions || REGION_ALL })
    })
      .then(r => r.text().then(t => ({ ok: r.ok, status: r.status, t })))
      .then(({ ok, status, t }) => {
        lastRaw = t.slice(0, 400);
        if (!ok) {
          if (status === 429 || status === 503) {
            apiCooldownUntil = Date.now() + 90000;
            logOnce('cool' + status, '接口返回 ' + status + '（可能被限流），余量查询暂停 90 秒');
          } else {
            logOnce('http' + status, '型号余量接口 HTTP ' + status + '：' + t.slice(0, 200));
          }
          return null;
        }
        let j;
        try { j = JSON.parse(t); } catch (e) { logOnce('parse', '型号余量接口返回不是 JSON：' + t.slice(0, 200)); return null; }
        const map = modelIdleMap(j);
        if (!Object.keys(map).length) logOnce('nomap', '余量接口有返回但没解析到空闲数（字段名不是 idle/free？），点「导出诊断」看原始响应');
        return map;
      })
      .catch(e => { logOnce('apierr', '型号余量接口失败：' + e); return null; });
  }

  function pollModelIdle() {
    if (!cfg.targetModels.length) { updateModelState(); return; }
    if (document.hidden) return;                       // 后台标签页不查，少打扰站点
    if (Date.now() < apiCooldownUntil) return;         // 被限流后静默一段时间
    modelIdleByApi().then(map => {
      if (!map) return;
      modelIdle = map;
      updateModelState();
    });
  }

  function updateModelState() {
    const el = document.querySelector('#autodl-grab-panel [data-models-state]');
    if (!el) return;
    el.textContent = cfg.targetModels.length
      ? cfg.targetModels.map(m => m + ' 余量 ' + (lookupIdle(m) == null ? '?' : lookupIdle(m))).join('　')
      : '未限定：跟随页面勾选';
  }

  // 面板里的型号下拉框：从页面“GPU 型号”那一排生成
  function renderModelList() {
    const sel = document.querySelector('#autodl-grab-panel [data-models]');
    if (!sel) return;
    const list = [];
    for (const { text } of modelCheckboxes()) {
      const name = text.replace(/[（(][^）)]*[）)]/g, '').trim();
      if (name && name !== '全部' && !list.includes(name)) list.push(name);
    }
    const key = list.join('|');
    if (key === lastModelsKey && sel.options.length) { syncModelSelect(sel); return; }
    lastModelsKey = key;

    sel.innerHTML = '';
    const none = document.createElement('option');
    none.value = '';
    none.textContent = '（跟随页面勾选）';
    sel.appendChild(none);
    for (const name of list) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      sel.appendChild(opt);
    }
    syncModelSelect(sel);
  }

  // 把下拉框的值和配置对齐（配置里存的型号页面上暂时没有时显示“跟随页面”）
  function syncModelSelect(sel) {
    const current = cfg.targetModels[0] || '';
    const hit = [...sel.options].find(o => modelName(o.value) === modelName(current) && current);
    sel.value = hit ? current : '';
    if (current && !hit && !missingLogged) {
      missingLogged = true;
      log('页面上暂时没有型号「' + current + '」（配置保留）');
    }
  }

  // 表格是否过期：只看“目标型号余量”。余量未知就不猜，避免误刷新把监控打断
  function hasFreeByApi() {
    if (!api || !cfg.targetModels.length) return Promise.resolve(null);
    const idles = cfg.targetModels.map(m => lookupIdle(m)).filter(v => v != null);
    if (!idles.length) return Promise.resolve(null);
    return Promise.resolve(idles.some(v => v >= cfg.minIdle));
  }

  // ===== 页面表格是静态还是自己刷新？两个证据：表格文本指纹变化 + 页面自己重发 machine/list 的次数 =====
  function updateProbe() {
    const el = document.querySelector('#autodl-grab-panel [data-probe]');
    if (!el) return;
    const now = Date.now();
    const idleFor = now - (tableChangedAt || probeStart);
    const recent = tableChangedAt && idleFor < 15000;
    const staticFor60 = !recent && now - probeStart > 60000;

    let text;
    if (recent) text = `表格：动态（${secs(idleFor)}s 前刚更新 · 页面请求 ${pageReqCount} 次）`;
    else if (staticFor60) text = `表格：静态（${secs(now - probeStart)}s 未变 · 页面请求 ${pageReqCount} 次，不会自己刷新 → 需开「自动刷新」）`;
    else text = `表格：探测中（${secs(idleFor)}s 无变化）`;

    el.textContent = text;
    if (staticFor60 && !cfg.autoReload && !staticWarned) {
      staticWarned = true;
      log('探测结果：页面表格不自动刷新，建议打开面板里的「表格过期自动刷新」');
    }
  }

  // ===== 3.5 抢到后补 SSH：实例列表页等就绪 → 取登录指令 → 补发邮件 =====
  function rememberResponse(url, j) {
    try {
      respLog.push({ url, j });
      if (respLog.length > 12) respLog.shift();
    } catch (e) {}
  }

  function loadPending() {
    try { return JSON.parse(localStorage.getItem(PENDING_KEY) || 'null'); } catch (e) { return null; }
  }
  function savePending() {
    try { pending ? localStorage.setItem(PENDING_KEY, JSON.stringify(pending)) : localStorage.removeItem(PENDING_KEY); } catch (e) {}
  }

  // 在实例接口响应里找“刚创建的那台”（created_at 不早于抢到时间）
  function newestInstance() {
    if (!pending) return null;
    const since = pending.at - 120000;
    let best = null, bestTs = -Infinity;
    const walk = n => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (typeof n.uuid === 'string' && n.created_at) {
        const ts = Date.parse(n.created_at);
        if (!Number.isNaN(ts) && ts >= since && ts > bestTs) { best = n; bestTs = ts; }
      }
      Object.values(n).forEach(walk);
    };
    respLog.forEach(r => walk(r.j));
    return best;
  }

  // 从实例对象里拼 SSH 指令（不同接口字段名可能不同）
  function sshFromInstance(o) {
    if (!o) return '';
    let cmd = '', host = '', port = '', pwd = '';
    const walk = n => {
      if (!n || typeof n !== 'object') return;
      for (const [k, v] of Object.entries(n)) {
        if (typeof v === 'string' || typeof v === 'number') {
          const key = k.toLowerCase();
          if (/ssh_command|sshcommand/.test(key)) cmd = cmd || String(v);
          if (/proxy_host|ssh_host/.test(key)) host = host || String(v);
          if (/ssh_port|proxy_port|sshport/.test(key)) port = port || String(v);
          if (/root_password|ssh_password|sshpassword/.test(key)) pwd = pwd || String(v);
        } else walk(v);
      }
    };
    walk(o);
    if (!cmd && host && port) cmd = 'ssh -p ' + port + ' root@' + host;
    return cmd ? cmd + (pwd ? '\n密码：' + pwd : '') : '';
  }

  function sshFromPage() {
    const m = (document.body.innerText || '').match(/ssh\s+-p\s+\d+\s+root@[\w.-]+/i);
    return m ? m[0] : '';
  }

  // 页面上有「SSH登录 / 登录指令」入口就点一下（不花钱、可关闭）
  function revealSsh() {
    if (Date.now() - sshBtnClicked < 60000) return;
    const el = [...document.querySelectorAll('button, a, span, div')]
      .filter(e => e.childElementCount === 0 && /^(SSH ?登录|登录指令|SSH)$/.test((e.innerText || '').trim()) && e.offsetParent)
      .pop();
    if (el) { sshBtnClicked = Date.now(); log('点开 SSH 入口'); el.click(); }
  }

  async function watchSsh() {
    if (!pending || sshMailSent) return;
    if (!watchSince) watchSince = Date.now();
    // 标记太老（比如隔天再打开列表页）就不补发了
    if (Date.now() - pending.at > 30 * 60000) { log('待发 SSH 标记已过期，丢弃'); pending = null; savePending(); return; }
    const ssh = sshFromInstance(newestInstance()) || sshFromPage();
    if (!ssh) {
      if (Date.now() - watchSince > 15000) revealSsh();
      if (Date.now() - watchSince > 5 * 60000) {
        const h = pending.host;
        sshMailSent = true;
        pending = null; savePending();
        sendMail('AutoDL 抢卡成功（未取到 SSH）：' + h,
          '实例 5 分钟没就绪或没取到 SSH 指令，请到控制台查看。\n页面：' + location.href);
        log('超时，已发不含 SSH 的邮件');
      }
      return;
    }
    const h = pending.host, cell = pending.cellText, price = pending.price;
    sshMailSent = true;
    pending = null; savePending();
    log('取到 SSH 指令：' + ssh.split('\n')[0]);
    sendMail('AutoDL 抢卡成功（含 SSH）：' + h,
      '已提交创建\n主机：' + h + '\n空闲：' + cell + '\n价格：¥' + price + '/时\n\n' + ssh + '\n\n页面：' + location.href + '\n时间：' + new Date().toLocaleString());
    setBadge('已发含 SSH 的邮件');
  }

  function scan() {
    if (locked) return;
    renderModelList();

    // 目标卡型：余量 >0（或暂时查不到余量）才去勾选，勾选会让页面重新拉主机表
    if (cfg.targetModels.length) {
      const armed = cfg.targetModels.filter(m => { const v = lookupIdle(m); return v == null || v >= cfg.minIdle; });
      if (armed.length) applyModelFilter(armed);
    }

    const rows = hostRows();
    if (!rows.length && !emptyWarned) { emptyWarned = true; log('没找到主机行（页面结构可能变了），点面板「导出诊断到控制台」发我'); }
    const fp = rows.map(tr => [...tr.cells].map(td => td.innerText.trim()).join('|')).join(';');
    if (fp && fp !== tableFp) {
      if (tableFp) tableChangedAt = Date.now();
      tableFp = fp;
      dumpTable('表格更新'); // 页面数据一变就留一份现场
    }
    updateProbe();

    for (const tr of rows) {
      const info = idleOf(tr);
      if (!info || info.idle < cfg.minIdle) continue;
      if (!modelMatches(info.modelCell)) {
        const key = 'skip:' + info.host;
        if (Date.now() - (notifiedAt.get(key) || 0) > 30000) {
          notifiedAt.set(key, Date.now());
          log('跳过', info.host, '型号', info.modelCell, '不在目标里');
        }
        continue;
      }
      const price = priceOf(tr);
      if (cfg.maxPrice > 0 && (price == null || price > cfg.maxPrice)) {
        log('跳过', info.host, '价格', price, '超上限', cfg.maxPrice);
        continue;
      }
      if (!cfg.autoSubmit) {
        setBadge('有闲卡 ' + info.host + '（' + info.cellText + '），请手动创建');
        if (notifyOnce(info.host, '发现空闲主机 ' + info.host + '（' + info.cellText + '）')) {
          sendMail('AutoDL 发现闲卡：' + info.host,
            '主机：' + info.host + '\n空闲：' + info.cellText + '\n价格：' + (price == null ? '未识别' : '¥' + price + '/时') + '\n页面：' + location.href);
        }
        return;
      }
      grab({ tr, ...info, price }).catch(e => { log('出错', e); locked = false; });
      return;
    }

    const idleTxt = !cfg.targetModels.length ? ''
      : '｜' + cfg.targetModels.map(m => m + ':' + (lookupIdle(m) == null ? '?' : lookupIdle(m))).join(' ');
    setBadge('监控中… ' + rows.length + ' 台主机无闲卡' + idleTxt + (api ? '（接口已捕获）' : '（仅看表格）'));

    const modelHasIdle = cfg.targetModels.some(m => { const v = lookupIdle(m); return v != null && v >= cfg.minIdle; });
    if (modelHasIdle) nudgeRefresh();

    const idleMissing = cfg.targetModels.length && cfg.targetModels.some(m => lookupIdle(m) == null);
    if (cfg.targetModels.length && (idleMissing || ++modelTicks % 3 === 0)) pollModelIdle();
    if (++ticks % 2) return;
    hasFreeByApi().then(freeByApi => {
      if (locked || freeByApi !== true) return;
      log('目标型号余量 > 0，但表格里没有闲卡 → 页面数据可能过期');
      if (cfg.autoReload && Date.now() - armedAt > 10000 && Date.now() - lastReload > 30000) {
        lastReload = Date.now();
        log('刷新页面重拉');
        location.reload();
      }
    });
  }

  const restartTimer = () => { clearInterval(timer); timer = setInterval(scan, cfg.pollMs); };

  // ===== 4. 右上角配置面板 =====
  function buildPanel() {
    const box = document.createElement('div');
    box.id = 'autodl-grab-panel';
    box.innerHTML = `
      <style>
        #autodl-grab-panel{position:fixed;top:64px;right:12px;z-index:999999;width:252px;font:12px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:#fff;color:#333;border:1px solid #e5e5e5;border-radius:8px;box-shadow:0 4px 16px #0002;overflow:hidden}
        #autodl-grab-panel .h{display:flex;justify-content:space-between;padding:7px 10px;background:#f7f7f7;border-bottom:1px solid #eee;cursor:pointer;user-select:none}
        #autodl-grab-panel .b{padding:8px 10px}
        #autodl-grab-panel label{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 0}
        #autodl-grab-panel input[type=number]{width:76px;padding:2px 4px;border:1px solid #ddd;border-radius:4px;font:inherit}
        #autodl-grab-panel .tip{color:#999;font-size:11px;margin-top:6px}
        #autodl-grab-panel [data-probe]{color:#2a8;font-size:11px;margin-bottom:6px;border-bottom:1px dashed #eee;padding-bottom:6px}
        #autodl-grab-panel .models{margin:4px 0 2px;border-top:1px dashed #eee;border-bottom:1px dashed #eee;padding:4px 0}
        #autodl-grab-panel .models .lbl{color:#666;font-size:11px;margin-bottom:2px}
        #autodl-grab-panel .models select{width:100%;padding:2px 4px;border:1px solid #ddd;border-radius:4px;font:inherit;background:#fff}
        #autodl-grab-panel [data-models-state]{color:#2a8;font-size:11px;margin-top:3px}
        #autodl-grab-panel [data-diag]{margin-top:6px;width:100%;padding:4px 0;border:1px solid #ddd;background:#fafafa;border-radius:4px;cursor:pointer;font:inherit}
      </style>
      <div class="h" data-h>⚙ 抢卡设置<span data-caret>▾</span></div>
      <div class="b" data-b>
        <div data-probe>表格：探测中…</div>
        <label>自动提交创建<input type="checkbox" data-k="autoSubmit"></label>
        <label>表格过期自动刷新<input type="checkbox" data-k="autoReload"></label>
        <label>浏览器通知<input type="checkbox" data-k="notifyOn"></label>
        <label>抢到后发邮件<input type="checkbox" data-k="mailNotify"></label>
        <label>最低空闲卡数<input type="number" min="1" max="8" step="1" data-k="minIdle"></label>
        <label>最高单卡价 ¥/时<input type="number" min="0" step="0.01" data-k="maxPrice"></label>
        <label>扫描间隔 ms<input type="number" min="1000" step="1000" data-k="pollMs"></label>
        <div class="models">
          <div class="lbl">目标卡型</div>
          <select data-models></select>
          <div data-models-state></div>
        </div>
        <button data-diag>导出诊断到控制台</button>
        <div class="tip">选了型号后：盯它的余量（即型号后 空闲/总数），变成非 0 才自动勾选、等主机表出卡。</div>
      </div>`;
    document.body.appendChild(box);

    const inputs = [...box.querySelectorAll('[data-k]')];
    const sync = () => inputs.forEach(el => {
      const v = cfg[el.dataset.k];
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
    });
    sync();

    box.addEventListener('change', e => {
      const el = e.target;
      if (el.matches && el.matches('select[data-models]')) {
        cfg.targetModels = el.value ? [el.value] : [];
        modelIdle = {};
        saveCfg();
        log('目标卡型：', cfg.targetModels[0] || '(跟随页面)');
        applyModelFilter(cfg.targetModels.filter(m => { const v = lookupIdle(m); return v == null || v >= cfg.minIdle; }));
        pollModelIdle();
        updateModelState();
        return;
      }
      if (!el.dataset || !el.dataset.k) return;
      const k = el.dataset.k;
      let v = el.type === 'checkbox' ? el.checked : parseFloat(el.value);
      if (Number.isNaN(v)) { sync(); return; }
      if (k === 'minIdle') v = Math.max(1, Math.min(8, Math.round(v)));
      if (k === 'pollMs') v = Math.max(1000, Math.round(v));
      if (k === 'maxPrice') v = Math.max(0, v);
      cfg[k] = v; saveCfg();
      if (k === 'pollMs') { restartTimer(); log('扫描间隔已改为', cfg.pollMs, 'ms'); }
      if (k === 'autoReload') log('表格过期自动刷新:', cfg.autoReload);
      sync();
    });

    box.querySelector('[data-diag]').addEventListener('click', () => dumpTable('手动', true));

    box.querySelector('[data-h]').addEventListener('click', () => {
      const b = box.querySelector('[data-b]');
      const collapsed = b.style.display === 'none';
      b.style.display = collapsed ? '' : 'none';
      box.querySelector('[data-caret]').textContent = collapsed ? '▾' : '▸';
    });
  }

  // ===== 5. 启动（SPA 文本要等渲染出来） =====
  async function start() {
    pending = loadPending();
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      const t = document.body.innerText || '';
      if (/克隆实例/.test(t)) break;
      if (pending && /运行中|创建中|SSH|已关机/.test(t)) break;
      await sleep(500);
    }
    const bodyText = document.body.innerText || '';
    const isClone = /克隆实例/.test(bodyText);
    const isList = !!pending && (/console\/instance\/list/.test(location.pathname) || (/实例/.test(bodyText) && /运行中|创建中|SSH|已关机/.test(bodyText)));
    if (!isClone && !isList) { log('当前不是克隆实例/实例列表页，已退出'); return; }

    badge = document.createElement('div');
    badge.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:999999;background:#111c;color:#7f7;font:12px/1.6 ui-monospace,monospace;padding:6px 10px;border-radius:6px;pointer-events:none';
    document.body.appendChild(badge);
    setBadge('已启动');
    buildPanel();
    probeStart = Date.now();
    if (window.Notification && Notification.permission === 'default') Notification.requestPermission();
    log('启动：' + (isClone ? '克隆页，每 ' + cfg.pollMs + 'ms 扫描主机表' : '实例列表页，等实例就绪后补发 SSH'));
    if (isClone) {
      renderModelList();
      updateModelState();
      if (cfg.targetModels.length) { pollModelIdle(); }
      restartTimer();
      scan();
    } else {
      setBadge('等待实例就绪，补发 SSH');
      watchSsh();
      setInterval(watchSsh, 2000);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
