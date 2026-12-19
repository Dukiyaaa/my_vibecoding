// ==UserScript==
// @name         LeetCode 就地可视化调试助手（C++ 本地执行）
// @namespace    leetcode-viz
// @version      0.2.0
// @description  悬浮面板：读取力扣 C++ 代码与用例，交给本地服务真实执行，直接在力扣页面内单步可视化（无需跳转）
// @author       WorkBuddy
// @match        https://leetcode.cn/problems/*
// @match        https://leetcode.com/problems/*
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      127.0.0.1
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const uw = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
  const HOST_ID = 'lc-viz-helper-root';
  const SERVICE = 'http://127.0.0.1:17890';
  let panelShadow = null;
  let customNames = [];  // 用户自定义要标注的变量名(小写),留空则用内置规则

  /* ---------------- 工具函数 ---------------- */

  function splitTopLevel(s) {
    const out = [];
    let cur = '', depth = 0, quote = null;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (quote) {
        cur += c;
        if (c === quote && s[i - 1] !== '\\') quote = null;
        continue;
      }
      if (c === '"' || c === "'") { quote = c; cur += c; continue; }
      if ('<([{'.indexOf(c) >= 0) depth++;
      if ('>)]}'.indexOf(c) >= 0) depth--;
      if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; }
      else cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  function normType(t) {
    return String(t || '')
      .replace(/\bconst\b/g, '')
      .replace(/[&]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function cppValue(type, raw) {
    let t = normType(type);
    let v = String(raw == null ? '' : raw).trim();
    const named = v.match(/^\w+\s*=\s*(.*)$/);
    if (named) v = named[1].trim();

    if (t.indexOf('vector<') === 0) {
      const inner = t.slice(t.indexOf('<') + 1, t.lastIndexOf('>')).trim();
      let items;
      if (v.indexOf('[') === 0) {
        const body = v.replace(/^\[/, '').replace(/\]$/, '').trim();
        items = body ? splitTopLevel(body) : [];
      } else {
        items = v ? [v] : [];
      }
      return '{' + items.map(function (x) { return cppValue(inner, x); }).join(', ') + '}';
    }
    if (/^(int|long|long long|short|size_t|unsigned)$/.test(t)) {
      const n = parseInt(v, 10);
      return String(isNaN(n) ? 0 : n);
    }
    if (/^(double|float)$/.test(t)) {
      const n = parseFloat(v);
      return String(isNaN(n) ? 0 : n);
    }
    if (t === 'bool') return (v === 'true' || v === '1') ? 'true' : 'false';
    if (t === 'char') return "'" + v.replace(/^['"]|['"]$/g, '').slice(0, 1) + "'";
    if (t === 'string') return JSON.stringify(v.replace(/^['"]|['"]$/g, ''));
    return v;
  }

  function parseSignature(code) {
    let src = code;
    const pub = src.indexOf('public:');
    if (pub >= 0) src = src.slice(pub + 7);
    const re = /([\w:<>,\s\*&]+?)\s+(\w+)\s*\(([^)]*)\)\s*(?:const\s*)?\{/;
    const m = re.exec(src);
    if (!m) return null;
    const ret = m[1].trim().replace(/^(virtual|static|inline)\s+/, '').trim();
    const name = m[2];
    const params = splitTopLevel(m[3]).filter(Boolean).map(function (p, i) {
      let seg = p.replace(/=.*$/, '').trim();
      let nm = seg.replace(/\[\s*\]$/, '').trim().split(/\s+/).pop() || ('p' + i);
      let ty = seg.slice(0, Math.max(0, seg.length - nm.length)).trim();
      if (!ty) { nm = 'p' + i; ty = seg; }
      return { type: ty, name: nm };
    });
    return { ret: ret, name: name, params: params };
  }

  function makePrint(retType) {
    const t = normType(retType);
    if (t === 'void') return '';
    if (t.indexOf('vector<vector<') === 0) {
      return 'cout << "["; for (size_t i=0;i<ret.size();++i){ if(i) cout << ", "; cout << "["; for(size_t j=0;j<ret[i].size();++j){ if(j) cout << ", "; cout << ret[i][j]; } cout << "]"; } cout << "]" << endl;';
    }
    if (t.indexOf('vector<') === 0) {
      return 'cout << "["; for (size_t i=0;i<ret.size();++i){ if(i) cout << ", "; cout << ret[i]; } cout << "]" << endl;';
    }
    return 'cout << ret << endl;';
  }

  function buildFullProgram(code, tc) {
    const userCode = String(code || '').trim();
    if (!userCode) throw new Error('代码为空');
    if (/\bint\s+main\s*\(/.test(userCode)) return userCode;

    const sig = parseSignature(userCode);
    if (!sig) throw new Error('没找到 Solution 里的方法签名');

    const lines = String(tc || '').split(/\r?\n/).map(function (x) { return x.trim(); })
      .filter(Boolean)
      .map(function (x) { return x.replace(/^\w+\s*=\s*/, '').trim(); });

    const decls = sig.params.map(function (p, i) {
      return normType(p.type) + ' ' + p.name + ' = ' + cppValue(p.type, lines[i] || '') + ';';
    }).join('\n  ');

    const args = sig.params.map(function (p) { return p.name; }).join(', ');
    const print = makePrint(sig.ret);

    return [
      '#include <iostream>',
      '#include <vector>',
      '#include <string>',
      '#include <algorithm>',
      '#include <unordered_map>',
      '#include <map>',
      '#include <set>',
      '#include <queue>',
      '#include <stack>',
      'using namespace std;',
      '',
      userCode,
      '',
      'int main() {',
      '  ' + decls,
      '  Solution sol;',
      '  auto ret = sol.' + sig.name + '(' + args + ');',
      print ? ('  ' + print) : '',
      '  return 0;',
      '}'
    ].join('\n');
  }

  function tutorUrl(full, embed) {
    const page = embed ? 'iframe-embed.html' : 'visualize.html';
    let u = 'https://pythontutor.com/' + page + '?via=ai#code='
      + encodeURIComponent(full) + '&mode=display&py=cpp';
    if (embed) u += '&curInstr=0';
    return u;
  }

  function openTab(url) {
    try { GM_openInTab(url, { active: true }); }
    catch (e) {
      try { GM_openInTab(url, true); }
      catch (e2) { window.open(url, '_blank'); }
    }
  }

  /* ---------------- 从力扣页面读数据 ---------------- */

  function readCode() {
    try {
      const models = uw.monaco && uw.monaco.editor && uw.monaco.editor.getModels();
      if (models && models.length) {
        let m = models.find(function (x) {
          const p = (x.uri && x.uri.path) || '';
          return /solution|\.cpp|\.cc|c\+\+/i.test(p);
        });
        if (!m) m = models.slice().sort(function (a, b) {
          return b.getValue().length - a.getValue().length;
        })[0];
        if (m) return m.getValue();
      }
    } catch (e) { /* monaco 未就绪 */ }

    const lineEls = document.querySelectorAll('.view-lines .view-line');
    if (lineEls.length) {
      return Array.prototype.map.call(lineEls, function (l) {
        return l.textContent.replace(/\u00a0/g, ' ');
      }).join('\n');
    }
    return '';
  }

  function readLang() {
    try {
      const models = uw.monaco && uw.monaco.editor && uw.monaco.editor.getModels();
      if (models && models.length && models[0].getLanguageId) return models[0].getLanguageId();
    } catch (e) { /* ignore */ }
    const el = document.querySelector('.ant-select-selection-selected-value, [class*="language-select"]');
    return el ? el.textContent.trim() : '';
  }

  function looksLikeCode(v) {
    if (!v) return false;
    if (/class\s+Solution|#include|public\s*:|\bvector\s*<|\bint\s+main\s*\(/.test(v)) return true;
    return (/[{};]/.test(v) && /\b(return|for|while|if)\b/.test(v));
  }

  function looksLikeCase(v) {
    if (!v || looksLikeCode(v)) return false;
    const lines = v.split(/\r?\n/).filter(function (x) { return x.trim(); });
    if (lines.length > 12) return false;
    if (v.length > 400) return false;
    return true;
  }

  function collectTestcaseCandidates() {
    const code = (readCode() || '').trim();
    const codeHead = code.slice(0, 60);
    const nodes = Array.prototype.slice.call(
      document.querySelectorAll('textarea, [contenteditable="true"]')
    );
    let list = [];
    nodes.forEach(function (el) {
      const tag = (el.tagName || '').toLowerCase();
      const v = (tag === 'textarea' ? (el.value || '') : (el.innerText || '')).trim();
      if (!v) return;
      if (code && (v === code || (codeHead && v.indexOf(codeHead) === 0))) return;
      if (looksLikeCode(v)) return;
      const score = (looksLikeCase(v) ? 100 : 0) + (el.offsetParent !== null ? 10 : 0);
      list.push({ value: v, score: score });
    });
    const seen = {};
    list = list.filter(function (x) {
      const k = x.value.slice(0, 200);
      if (seen[k]) return false;
      seen[k] = 1;
      return true;
    });
    list.sort(function (a, b) { return b.score - a.score; });
    return list;
  }

  function readTestcase() {
    const c = collectTestcaseCandidates();
    return c.length ? c[0].value : '';
  }

  function slug() {
    const m = location.pathname.match(/\/problems\/([^/]+)/);
    return m ? m[1] : 'unknown';
  }

  function setStatus(msg, isError) {
    const el = panelShadow && panelShadow.getElementById('lcviz-status');
    if (!el) return;
    el.textContent = msg || '';
    el.style.color = isError ? '#ff8a8a' : '#8ad6a0';
  }

  /* ---------------- 快照渲染 ---------------- */

  // 判断一段值字符串是否可画成格子:数组 [..] / 字符串 ".." / 字符 'x'
  function isArrayVal(v) {
    if (typeof v !== 'string') return false;
    const t = v.trim();
    return /^\[[\s\S]*\]$/.test(t)   // 数组
      || /^"[\s\S]*"$/.test(t)       // 字符串 "ccbbcc"
      || /^'[^']*'$/.test(t);        // 单字符 'c'
  }

  // 把服务返回的数组/字符串解析成 JS 数组(元素是字符串),失败返回 null
  // 数组 -> JSON.parse; "abc" -> ['a','b','c']; 'c' -> ['c']
  function parseArrayVal(v) {
    if (!isArrayVal(v)) return null;
    const t = v.trim();
    try {
      if (t[0] === '[') return JSON.parse(t);
      // 用 JSON.parse 解码转义(如 \n \" \\),拿到真实字符串再拆成字符
      const raw = JSON.parse(t[0] === "'" ? ('"' + t.slice(1, -1).replace(/"/g, '\\"') + '"') : t);
      return Array.prototype.slice.call(String(raw));  // 拆成字符数组
    } catch (e) { return null; }
  }

  // 自定义名单里的配色池(按出现顺序循环分配)
  const CUSTOM_COLORS = ['#c084fc', '#fb923c', '#f87171', '#fbbf24', '#34d399', '#f472b6', '#60a5fa', '#a78bfa'];

  // 从变量名推断它指向哪个数组的下标,以及高亮色
  function pointerInfo(name) {
    const n = name.toLowerCase();
    // 自定义名单优先:命中则按其在名单中的顺序分配颜色
    const ci = customNames.indexOf(n);
    if (ci >= 0) return { arr: null, color: CUSTOM_COLORS[ci % CUSTOM_COLORS.length] };
    // 内置规则
    if (/^(i|idx|index|first|outer|p)$/.test(n)) return { arr: null, color: '#c084fc' };
    if (/left|l$|lo$|low/.test(n)) return { arr: 'left', color: '#fb923c' };
    if (/right|r$|hi$|high/.test(n)) return { arr: 'right', color: '#f87171' };
    if (/^(mid|m)$/.test(n)) return { arr: 'mid', color: '#fbbf24' };
    if (/^(j|k|s|cur|current)$/.test(n)) return { arr: null, color: '#60a5fa' };
    return null;
  }

  function createPanel() {
    if (document.getElementById(HOST_ID)) return;

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;z-index:2147483600;right:18px;bottom:80px;';
    document.body.appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });
    panelShadow = shadow;
    const style = document.createElement('style');
    style.textContent = [
      ':host{all:initial;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;}',
      '.fab{width:52px;height:52px;border-radius:50%;background:#2563eb;color:#fff;border:none;',
      'cursor:pointer;font-size:22px;box-shadow:0 4px 14px rgba(0,0,0,.35);display:flex;',
      'align-items:center;justify-content:center;user-select:none;}',
      '.fab:hover{background:#1d4ed8;}',
      '.panel{width:min(620px,calc(100vw - 32px));max-height:calc(100vh - 110px);overflow:auto;',
      'background:#111827;color:#e5e7eb;border:1px solid #334155;border-radius:12px;',
      'box-shadow:0 10px 40px rgba(0,0,0,.5);padding:14px;font-size:13px;}',
      '.hidden{display:none;}',
      '.head{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;',
      'cursor:grab;user-select:none;padding:2px 0 6px;border-bottom:1px solid #1f2937;}',
      '.head:active{cursor:grabbing;}',
      '.head b{font-size:14px;color:#93c5fd;}',
      '.head .grip{color:#4b5563;font-size:12px;margin-left:6px;}',
      '.head button{background:transparent;border:none;color:#9ca3af;font-size:20px;cursor:pointer;}',
      'select{width:100%;box-sizing:border-box;background:#0b1220;color:#dbeafe;border:1px solid #334155;',
      'border-radius:6px;padding:5px;font-size:12px;margin-bottom:5px;}',
      '.meta{font-size:11px;color:#9ca3af;margin-bottom:10px;}',
      '.sec{margin-bottom:10px;}',
      '.sec-title{font-size:11px;color:#94a3b8;margin-bottom:4px;display:flex;',
      'justify-content:space-between;align-items:center;}',
      'textarea{width:100%;box-sizing:border-box;background:#0b1220;color:#dbeafe;',
      'border:1px solid #334155;border-radius:6px;padding:8px;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;',
      'resize:vertical;}',
      '.actions{display:flex;gap:8px;margin:8px 0;}',
      'button.act{flex:1;padding:8px;border-radius:6px;border:1px solid #334155;',
      'background:#1f2937;color:#e5e7eb;cursor:pointer;font-size:13px;}',
      'button.act:hover{border-color:#60a5fa;}',
      'button.primary{background:#2563eb;border-color:#2563eb;color:#fff;}',
      'button.primary:hover{background:#1d4ed8;}',
      '.status{min-height:18px;font-size:12px;margin:6px 0;}',
      '.tip{font-size:11px;color:#6b7280;line-height:1.5;margin-top:8px;border-top:1px solid #1f2937;padding-top:8px;}',
      /* ---- 就地可视化区 ---- */
      '.viz{margin-top:10px;border-top:1px solid #1f2937;padding-top:10px;}',
      '.vizhead{display:flex;align-items:center;gap:6px;margin-bottom:8px;}',
      '.vizhead .ctl{background:#1f2937;border:1px solid #334155;color:#e5e7eb;border-radius:6px;',
      'padding:4px 10px;cursor:pointer;font-size:12px;}',
      '.vizhead .ctl:hover{border-color:#60a5fa;}',
      '.vizhead .ctl.play{background:#2563eb;border-color:#2563eb;color:#fff;}',
      '.vizhead .ctl.follow{font-size:11px;padding:3px 8px;}',
      '.vizhead .ctl.follow.on{color:#6ee7b7;border-color:#34d399;}',
      '.vizhead .count{margin-left:auto;font-size:12px;color:#93c5fd;font-variant-numeric:tabular-nums;}',
      'input[type=range]{width:100%;accent-color:#60a5fa;margin:2px 0 0;}',
      '.vizgrid{display:flex;flex-direction:column;gap:8px;}',
      '.codebox{background:#0b1220;border:1px solid #334155;border-radius:6px;padding:4px 0;',
      'height:min(52vh,440px);overflow:auto;font:12px/1.6 ui-monospace,Menlo,Consolas,monospace;}',
      '.cl{display:flex;white-space:pre;padding:0 6px;border-left:3px solid transparent;}',
      '.cl .ln{color:#475569;width:26px;flex:none;text-align:right;margin-right:8px;user-select:none;}',
      '.cl .tx{color:#cbd5e1;}',
      '.cl.cur{background:#1e3a5f;border-left-color:#60a5fa;}',
      '.cl.cur .tx{color:#fff;}',
      '.varbox{background:#0b1220;border:1px solid #334155;border-radius:6px;padding:16px 10px 8px;',
      'max-height:180px;overflow:auto;font:12px/1.6 ui-monospace,Menlo,Consolas,monospace;}',
      '.vrow{display:flex;align-items:center;min-height:28px;margin-bottom:8px;white-space:nowrap;}',
      '.vn{color:#c4b5fd;flex:none;min-width:46px;}',
      '.vc{color:#64748b;flex:none;}',
      '.vv{color:#e5e7eb;word-break:break-all;flex:1;}',
      '.arr{display:inline-flex;flex:1;flex-wrap:wrap;gap:10px 4px;justify-content:flex-start;align-items:center;vertical-align:middle;}',
      '.cell{display:inline-flex;align-items:center;justify-content:center;min-width:26px;height:24px;',
      'padding:0 4px;border-radius:4px;background:#1e293b;border:1px solid #334155;color:#e5e7eb;position:relative;}',
      '.cell.hl{border-width:2px;font-weight:700;}',
      '.tag{position:absolute;top:-9px;font-size:9px;line-height:1;padding:0 2px;border-radius:3px;color:#0b1220;}',
      '.legend{display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:#94a3b8;margin:4px 0 8px;}',
      '.legend i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:3px;vertical-align:middle;}',
      '.outbox{margin-top:8px;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;color:#6ee7b7;}',
      '.hintline{font-size:11px;color:#fbbf24;margin:4px 0;}',
      /* ---- 配置区折叠 + 自定义变量名 ---- */
      '.togglecfg{font-size:11px;color:#93c5fd;background:#1f2937;border:1px solid #334155;',
      'border-radius:6px;padding:4px 10px;cursor:pointer;margin-bottom:8px;}',
      '.togglecfg:hover{border-color:#60a5fa;}',
      '.namerow{display:flex;gap:6px;align-items:center;margin:4px 0 8px;flex-wrap:wrap;}',
      '.namerow label{font-size:11px;color:#94a3b8;white-space:nowrap;}',
      '.namerow input{flex:1;min-width:150px;box-sizing:border-box;background:#0b1220;color:#dbeafe;',
      'border:1px solid #334155;border-radius:6px;padding:4px 8px;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;}',
      '.namerow button{flex:none;padding:4px 10px;font-size:11px;background:#1f2937;border:1px solid #334155;',
      'border-radius:6px;color:#e5e7eb;cursor:pointer;}',
      '.namerow button:hover{border-color:#60a5fa;}'
    ].join('\n');
    shadow.appendChild(style);

    const fab = document.createElement('button');
    fab.className = 'fab';
    fab.textContent = '⚡';
    fab.title = 'LeetCode 就地可视化调试助手';
    shadow.appendChild(fab);

    const panel = document.createElement('div');
    panel.className = 'panel hidden';
    panel.innerHTML = [
      '<div class="head"><div><b>⚡ LC 就地可视化</b><span class="grip">⠿ 拖标题栏移动</span></div>',
      '<button id="lcviz-close">×</button></div>',
      '<div class="meta" id="lcviz-meta"></div>',
      '<div id="lcviz-config">',
      '<div class="sec"><div class="sec-title"><span>① 当前代码（编辑器自动读取，可改）</span>',
      '<button class="act" id="lcviz-refresh" style="flex:none;padding:2px 8px;font-size:11px;">刷新</button></div>',
      '<textarea id="lcviz-code" rows="6" spellcheck="false"></textarea></div>',
      '<div class="sec"><div class="sec-title"><span>② 测试用例（选来源，可改）</span>',
      '<button class="act" id="lcviz-refresh-tc" style="flex:none;padding:2px 8px;font-size:11px;">重抓</button></div>',
      '<select id="lcviz-tc-source" title="从页面检测到的候选，选一个"></select>',
      '<textarea id="lcviz-tc" rows="2" spellcheck="false"></textarea></div>',
      '<div class="sec"><div class="sec-title"><span>③ 拼好的完整 C++（可手动改）</span>',
      '<button class="act" id="lcviz-build" style="flex:none;padding:2px 8px;font-size:11px;">重新生成</button></div>',
      '<textarea id="lcviz-full" rows="5" spellcheck="false"></textarea></div>',
      '<div class="actions">',
      '<button class="act primary" id="lcviz-run">▶ 就地可视化</button>',
      '<button class="act" id="lcviz-newtab">备用：Python Tutor</button>',
      '</div>',
      '</div>',
      '<button class="togglecfg hidden" id="lcviz-toggle-config">▸ 展开代码 / 用例配置</button>',
      '<div class="status" id="lcviz-status"></div>',
      '<div class="namerow hidden" id="lcviz-namerow">',
      '<label>标注变量</label>',
      '<input id="lcviz-names" placeholder="把变量当指针贴到数组格子上，如 slow,pos；留空自动识别 left/right，点应用即生效" spellcheck="false">',
      '<button id="lcviz-names-apply">应用</button>',
      '</div>',
      '<div class="viz hidden" id="lcviz-viz">',
      '<div id="lcviz-vizbody"></div>',
      '<div class="namerow watchrow" id="lcviz-watchrow">',
      '<label>监视变量</label>',
      '<input id="lcviz-watch" placeholder="强制记录变量值到每一步，如 right,ans；留空=只记录自动识别的变量，填后要重新可视化" spellcheck="false">',
      '</div>',
      '</div>'
    ].join('\n');
    shadow.appendChild(panel);

    const $ = function (id) { return shadow.getElementById(id); };

    // ---- 可视化状态 ----
    let vizData = null;      // {steps, source, output, count}
    let cur = 0;             // 当前步索引
    let playing = false;
    let playTimer = null;
    let autoFollow = GM_getValue('viz_auto_follow', 1) !== 0;  // 代码框视口跟随当前行
    let fullEdited = false;  // 用户是否手动改过③区完整程序(改过则尊重手动内容,否则每次用当前代码+用例重生成)

    // 自定义变量名:从持久化读取
    customNames = String(GM_getValue('viz_custom_names', '') || '')
      .split(',').map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean);
    $('lcviz-names').value = customNames.join(', ');
    // 额外监视变量:从持久化读取(影响服务端快照,填后需重新可视化)
    $('lcviz-watch').value = String(GM_getValue('viz_watch', '') || '');

    // 折叠/展开配置区
    function setConfigCollapsed(collapsed) {
      $('lcviz-config').classList.toggle('hidden', collapsed);
      $('lcviz-toggle-config').classList.toggle('hidden', !collapsed);
      $('lcviz-toggle-config').textContent = collapsed
        ? '▸ 展开代码 / 用例配置' : '▾ 收起代码 / 用例配置';
    }

    // 应用自定义变量名 -> 更新图例并即时重渲染
    function applyNames() {
      const raw = $('lcviz-names').value;
      customNames = String(raw).split(',').map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean);
      GM_setValue('viz_custom_names', customNames.join(', '));
      if (vizData) {
        renderViz();
        setStatus(customNames.length
          ? ('已应用 ' + customNames.length + ' 个自定义变量，格子上会标注它们', false)
          : '已清空自定义变量，恢复自动识别', false);
      } else {
        setStatus('自定义变量已保存，下次可视化生效', false);
      }
    }

    function shortLabel(v) {
      const one = String(v).replace(/\s+/g, ' ').trim();
      return one.length > 46 ? one.slice(0, 46) + '…' : one;
    }

    function fillTestcaseSource(keepCurrentText) {
      const cands = collectTestcaseCandidates();
      const sel = $('lcviz-tc-source');
      const prev = $('lcviz-tc').value.trim();
      sel.innerHTML = '';
      const cached = GM_getValue('tc_' + slug(), '') || '';
      const options = cands.map(function (x) { return x.value; });
      if (cached && options.indexOf(cached) < 0) options.unshift(cached);
      if (!options.length) {
        const o = document.createElement('option');
        o.textContent = '未检测到用例，请直接在下方输入框粘贴';
        o.value = '';
        sel.appendChild(o);
        if (!keepCurrentText) $('lcviz-tc').value = '';
        return;
      }
      options.forEach(function (v, i) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = (i === 0 ? '✓ 推荐：' : '候选' + i + '：') + shortLabel(v);
        sel.appendChild(o);
      });
      let chosen = 0;
      if (cached && options.indexOf(cached) >= 0) chosen = options.indexOf(cached);
      else if (prev && options.indexOf(prev) >= 0) chosen = options.indexOf(prev);
      sel.value = options[chosen];
      if (!keepCurrentText || !prev) $('lcviz-tc').value = options[chosen];
    }

    function fill() {
      const code = readCode();
      const lang = readLang();
      $('lcviz-code').value = code;
      fillTestcaseSource(false);
      $('lcviz-meta').textContent = '题目：' + slug() + '　语言：' + (lang || '未识别')
        + (/cpp|c\+\+/i.test(lang) ? '' : '　⚠ 本脚本面向 C++');
      if (!code) setStatus('没读到编辑器代码，请确认代码区已加载', true);
      else setStatus('已读取代码；用例已自动识别，不对可在②里切换来源或直接改', false);
    }

    function doBuild(quiet) {
      try {
        const full = buildFullProgram($('lcviz-code').value, $('lcviz-tc').value);
        $('lcviz-full').value = full;
        fullEdited = false;  // 自动重生成后,清除手动编辑标记
        GM_setValue('tc_' + slug(), $('lcviz-tc').value);
        if (!quiet) setStatus('已生成完整程序（' + full.length + ' 字符），点「就地可视化」执行', false);
        return full;
      } catch (e) {
        setStatus('生成失败：' + e.message, true);
        return null;
      }
    }

    // 可视化前确保用当前①代码+②用例生成程序。
    // 若用户手动改过③区则尊重手动内容;否则总是重新生成,避免用例/代码更新后跑了旧缓存。
    function ensureFreshFull() {
      const tc = $('lcviz-tc').value.trim();
      if (!tc) {
        setStatus('⚠ 用例为空：没读到本题测试用例。请在上方②区粘贴用例（如 abcabcbb）或点「重抓」，再可视化', true);
        return null;
      }
      if (fullEdited) return $('lcviz-full').value.trim();
      return doBuild(true);  // 静默重生成,不覆盖后面的"正在连接"提示
    }

    function escapeHtml(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    // 渲染一个变量的值(可能是数组 -> 画成带指针标注的格子)
    function renderValue(name, val) {
      const arr = parseArrayVal(val);
      if (arr) {
        // 收集所有指向数组的整数型变量作为指针
        const ptrs = [];
        const vars = (vizData.steps[cur] && vizData.steps[cur].vars) || {};
        Object.keys(vars).forEach(function (pn) {
          if (pn === name) return;
          if (!/^-?\d+$/.test(vars[pn])) return;
          const info = pointerInfo(pn);
          if (!info) return;
          const idx = parseInt(vars[pn], 10);
          if (idx >= 0 && idx < arr.length) ptrs.push({ name: pn, idx: idx, color: info.color });
        });
        let cells = '';
        for (let i = 0; i < arr.length; i++) {
          const marks = ptrs.filter(function (p) { return p.idx === i; });
          let tags = '';
          const seen = {};
          marks.forEach(function (p) {
            if (seen[p.name]) return;
            seen[p.name] = 1;
            tags += '<span class="tag" style="background:' + p.color + '">' + escapeHtml(p.name) + '</span>';
          });
          const hlest = marks.length ? ' hl' : '';
          const border = marks.length ? ('border-color:' + marks[0].color + ';') : '';
          let cellTxt = String(arr[i]);
          if (cellTxt === ' ') cellTxt = '␣';        // 空格可见化
          else if (cellTxt === '\t') cellTxt = '⇥';   // 制表符可见化
          else if (cellTxt === '') cellTxt = '∅';
          cells += '<span class="cell' + hlest + '" style="' + border + '">'
            + tags + escapeHtml(cellTxt) + '</span>';
        }
        return '<span class="arr">' + cells + '</span>';
      }
      return '<span class="' + (isArrayVal(val) ? 'vv' : 'vv') + '">' + escapeHtml(val) + '</span>';
    }

    function renderViz() {
      const box = $('lcviz-vizbody');
      if (!vizData || !vizData.steps.length) { box.innerHTML = ''; return; }
      const total = vizData.steps.length;
      const step = vizData.steps[cur];
      const srcLines = String(vizData.source || '').split('\n');
      const curLine = step.line;

      // 只显示 class Solution 段(过滤头文件与 main),但保留原始行号,保证高亮/跟随不错位
      let s = -1, e = -1, depth = 0, opened = false;
      for (let i = 0; i < srcLines.length; i++) {
        const code = srcLines[i].replace(/\/\/.*$/, '');
        if (s < 0 && /class\s+Solution\b/.test(code)) s = i;
        if (s >= 0) {
          for (let j = 0; j < code.length; j++) {
            if (code[j] === '{') { depth++; opened = true; }
            else if (code[j] === '}') depth--;
          }
          if (opened && depth <= 0) { e = i; break; }
        }
      }
      if (s < 0) { s = 0; e = srcLines.length - 1; }   // 找不到 class Solution 则全显示
      else if (e < 0) e = srcLines.length - 1;
      const lo = s + 1, hi = e + 1;                    // 转 1-based 行号
      const inSolution = curLine >= lo && curLine <= hi;

      // 代码区
      let codeHtml = '';
      for (let i = 0; i < srcLines.length; i++) {
        const ln = i + 1;
        if (ln < lo || ln > hi) continue;              // 隐藏头文件与 main
        const isCur = ln === curLine;
        codeHtml += '<div class="cl' + (isCur ? ' cur' : '') + '">'
          + '<span class="ln">' + ln + '</span>'
          + '<span class="tx">' + (escapeHtml(srcLines[i]) || ' ') + '</span></div>';
      }

      // 变量区
      let varHtml = '';
      const keys = Object.keys(step.vars);
      if (!keys.length) varHtml = '<div class="vrow" style="color:#64748b">（当前无变量）</div>';
      keys.forEach(function (k) {
        varHtml += '<div class="vrow"><span class="vn">' + escapeHtml(k)
          + '</span><span class="vc"> = </span>' + renderValue(k, step.vars[k]) + '</div>';
      });

      // 图例:有自定义变量时显示自定义配色,否则显示内置规则
      let legend = '<div class="legend">';
      if (customNames.length) {
        customNames.forEach(function (nm, i) {
          legend += '<span><i style="background:' + CUSTOM_COLORS[i % CUSTOM_COLORS.length]
            + '"></i>' + escapeHtml(nm) + '</span>';
        });
        legend += '<span style="color:#64748b">（内置规则已让位）</span>';
      } else {
        legend += '<span><i style="background:#c084fc"></i>i/外层</span>'
          + '<span><i style="background:#fb923c"></i>left</span>'
          + '<span><i style="background:#f87171"></i>right</span>'
          + '<span><i style="background:#fbbf24"></i>mid</span>';
      }
      legend += '</div>';

      // 本步说明(当前行在 main/头文件区时只报行号,不显示被隐藏的源码)
      let hint = '';
      const srcLine = srcLines[curLine - 1] || '';
      if (inSolution && srcLine.trim()) {
        hint = '<div class="hintline">▶ 执行完第 ' + curLine + ' 行：'
          + escapeHtml(srcLine.trim()) + '</div>';
      } else if (!inSolution) {
        hint = '<div class="hintline" style="color:#64748b">▶ 第 ' + curLine
          + ' 行（main 收尾 / 初始化，已隐藏）</div>';
      }

      const out = vizData.output ? ('<div class="outbox">程序输出：' + escapeHtml(vizData.output) + '</div>') : '';

      // 控制行(播放/单步/跟随/步数)+进度条,夹在代码框与变量框之间(位置固定,不随变量框高度跳动)
      const controls = [
        '<div class="vizctl">',
        '<div class="vizhead">',
        '<button class="ctl" id="lcviz-prev" title="上一步 (←)">◀</button>',
        '<button class="ctl play" id="lcviz-play" title="播放/暂停 (空格)">',
        playing ? '⏸ 暂停' : '▶ 播放', '</button>',
        '<button class="ctl" id="lcviz-next" title="下一步 (→)">▶</button>',
        '<button class="ctl" id="lcviz-goto-end" title="跳到最后">⏭</button>',
        '<button class="ctl follow' + (autoFollow ? ' on' : '') + '" id="lcviz-follow" title="代码框自动跟随当前行（开关）">'
          + (autoFollow ? '◎ 跟随' : '○ 跟随') + '</button>',
        '<span class="count">步 ' + (cur + 1) + ' / ' + total + '　L' + curLine + '</span>',
        '</div>',
        '<input type="range" id="lcviz-range" min="0" max="' + (total - 1) + '" value="' + cur + '">',
        '</div>'
      ].join('');

      box.innerHTML = [
        hint + legend,
        '<div class="vizgrid">',
        '<div class="codebox" id="lcviz-codebox">' + codeHtml + '</div>',
        controls,
        '<div class="varbox">' + varHtml + '</div>',
        '</div>',
        out
      ].join('');

      $('lcviz-prev').addEventListener('click', function () { stepBy(-1); });
      $('lcviz-next').addEventListener('click', function () { stepBy(1); });
      $('lcviz-play').addEventListener('click', togglePlay);
      $('lcviz-goto-end').addEventListener('click', function () { stopPlay(); cur = total - 1; renderViz(); });
      $('lcviz-range').addEventListener('input', function (e) {
        stopPlay(); cur = parseInt(e.target.value, 10); renderViz();
      });
      $('lcviz-follow').addEventListener('click', function () {
        autoFollow = !autoFollow;
        GM_setValue('viz_auto_follow', autoFollow ? 1 : 0);
        renderViz();
      });

      // 视口跟随:把高亮的当前行滚到代码框垂直中央
      // 用 getBoundingClientRect 算视口相对差值,不依赖 offsetParent(否则会把上方控制栏高度算进去)
      if (autoFollow) {
        const cb = $('lcviz-codebox');
        const curEl = cb && cb.querySelector('.cl.cur');
        if (cb && curEl && curEl.offsetHeight) {
          const cbRect = cb.getBoundingClientRect();
          const curRect = curEl.getBoundingClientRect();
          // 当前行中心与代码框中心的纵向差;累加到现有 scrollTop(rect 已反映当前滚动位置)
          const delta = (curRect.top - cbRect.top) - (cb.clientHeight - curRect.height) / 2;
          cb.scrollTop += delta;
        }
      }
    }

    function stepBy(d) {
      if (!vizData) return;
      cur += d;
      if (cur < 0) cur = 0;
      if (cur >= vizData.steps.length) { cur = vizData.steps.length - 1; stopPlay(); }
      renderViz();
    }

    function togglePlay() {
      if (playing) stopPlay();
      else {
        if (!vizData) return;
        if (cur >= vizData.steps.length - 1) cur = 0;
        playing = true;
        playTimer = setInterval(function () { stepBy(1); }, 550);
        renderViz();
      }
    }

    function stopPlay() {
      playing = false;
      if (playTimer) { clearInterval(playTimer); playTimer = null; }
      const b = $('lcviz-play');
      if (b) b.textContent = '▶ 播放';
    }

    // ---- 调本地服务执行 ----
    function runLocal() {
      const full = ensureFreshFull();
      if (!full) return;
      stopPlay();
      setStatus('正在连接本地服务 ' + SERVICE + ' …', false);
      const watchRaw = $('lcviz-watch').value.trim();
      const watch = watchRaw.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
      GM_setValue('viz_watch', watchRaw);
      let body;
      try { body = JSON.stringify({ code: full, watch: watch }); }
      catch (e) { setStatus('数据编码失败：' + e.message, true); return; }

      GM_xmlhttpRequest({
        method: 'POST',
        url: SERVICE + '/trace',
        headers: { 'Content-Type': 'application/json' },
        data: body,
        timeout: 30000,
        onload: function (res) {
          let r;
          try { r = JSON.parse(res.responseText); }
          catch (e) { setStatus('服务返回无法解析（HTTP ' + res.status + '）', true); return; }
          if (!r.ok) { setStatus('执行失败：' + (r.error || '未知错误'), true); return; }
          if (!r.steps || !r.steps.length) {
            setStatus('已运行但没有捕获到步骤（检查代码是否被正常执行）', true);
            return;
          }
          vizData = r;
          cur = 0;
          $('lcviz-viz').classList.remove('hidden');
          $('lcviz-namerow').classList.remove('hidden');
          $('lcviz-watchrow').classList.remove('hidden');
          setConfigCollapsed(true);   // 收起上方配置区,把调试窗口顶到最上面
          renderViz();
          setStatus('执行完成，共 ' + r.count + ' 步，调试窗口已置顶 ✓', false);
        },
        onerror: function () {
          setStatus('连不上本地服务：请先启动 lcviz_server.py（或用备用方式）', true);
        },
        ontimeout: function () {
          setStatus('本地服务超时（可能死循环或用例过大）', true);
        }
      });
    }

    function openTutor() {
      const full = ensureFreshFull();
      if (!full) return;
      openTab(tutorUrl(full, false));
      setStatus('已在新标签打开 Python Tutor', false);
    }

    // ---- 事件绑定 ----
    fab.addEventListener('click', function () {
      const hidden = panel.classList.toggle('hidden');
      if (!hidden) fill();
      else stopPlay();
    });
    $('lcviz-close').addEventListener('click', function () { panel.classList.add('hidden'); stopPlay(); });
    $('lcviz-refresh').addEventListener('click', fill);
    $('lcviz-build').addEventListener('click', doBuild);
    $('lcviz-run').addEventListener('click', runLocal);
    $('lcviz-newtab').addEventListener('click', openTutor);
    $('lcviz-toggle-config').addEventListener('click', function () {
      setConfigCollapsed(!$('lcviz-config').classList.contains('hidden'));
    });
    $('lcviz-full').addEventListener('input', function () { fullEdited = true; });
    $('lcviz-watch').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { setStatus('监视变量已记下，点「就地可视化」重新执行生效', false); e.preventDefault(); }
    });
    $('lcviz-names-apply').addEventListener('click', applyNames);
    $('lcviz-names').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { applyNames(); e.preventDefault(); }
    });
    $('lcviz-tc-source').addEventListener('change', function (e) {
      $('lcviz-tc').value = e.target.value;
      setStatus('已切换用例来源，直接点「就地可视化」即用新用例', false);
    });
    $('lcviz-refresh-tc').addEventListener('click', function () {
      fillTestcaseSource(true);
      setStatus('已重新检测用例来源', false);
    });
    document.addEventListener('keydown', function (e) {
      if (panel.classList.contains('hidden')) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'TEXTAREA' || tag === 'INPUT') return;  // 输入时不劫持按键
      if (e.key === 'ArrowLeft') { stepBy(-1); e.preventDefault(); }
      else if (e.key === 'ArrowRight') { stepBy(1); e.preventDefault(); }
      else if (e.code === 'Space') { togglePlay(); e.preventDefault(); }
    });

    // ---- 拖动面板 ----
    const head = panel.querySelector('.head');
    let dragging = false, offX = 0, offY = 0;
    function applyPos(left, top) {
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      host.style.left = left + 'px';
      host.style.top = top + 'px';
    }
    const savedLeft = GM_getValue('viz_pos_left', null);
    const savedTop = GM_getValue('viz_pos_top', null);
    if (savedLeft != null && savedTop != null) {
      applyPos(Math.min(savedLeft, window.innerWidth - 80), Math.min(savedTop, window.innerHeight - 80));
    }
    head.addEventListener('mousedown', function (e) {
      if (e.target.tagName === 'BUTTON') return;
      dragging = true;
      const r = host.getBoundingClientRect();
      offX = e.clientX - r.left;
      offY = e.clientY - r.top;
      applyPos(r.left, r.top);
      e.preventDefault();
    });
    document.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      let left = Math.max(0, Math.min(e.clientX - offX, window.innerWidth - 60));
      let top = Math.max(0, Math.min(e.clientY - offY, window.innerHeight - 60));
      applyPos(left, top);
    });
    document.addEventListener('mouseup', function () {
      if (!dragging) return;
      dragging = false;
      const r = host.getBoundingClientRect();
      GM_setValue('viz_pos_left', r.left);
      GM_setValue('viz_pos_top', r.top);
    });
  }

  createPanel();
  setInterval(function () {
    if (!document.getElementById(HOST_ID) && document.body) createPanel();
  }, 1500);
})();
