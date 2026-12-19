#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
LeetCode 就地可视化 - 本地执行服务

工作流程:
  POST /trace  {code: 完整可编译的 C++ 程序}
      -> 源码插桩(每条语句后注入快照)
      -> g++ 编译
      -> 运行,捕获快照输出
      -> 解析为逐步 JSON 返回

快照输出到 stderr,带 __VIZ__ 前缀;程序自身的 cout 不受影响。
依赖:python3 标准库 + g++。无第三方依赖。
"""

import http.server
import socketserver
import subprocess
import tempfile
import os
import re
import json
import sys

PORT = 17890
MAX_STEPS = 3000
RUN_TIMEOUT = 12

# ---------------------------------------------------------------------------
# C++ 运行时支持:注入到源码中,提供 VizStr 和 __viz_snap
# ---------------------------------------------------------------------------
SUPPORT_CPP = r"""
#include <sstream>
#include <iostream>
#include <string>
#include <vector>
#include <map>
#include <set>
#include <unordered_map>
#include <unordered_set>
#include <utility>

static std::string vizQuote(const std::string& s){
  std::string o = "\"";
  for (char c : s) { if (c=='"'||c=='\\') o+='\\'; o+=c; }
  o += '"'; return o;
}
template<typename T> std::string VizStr(const T& v){ std::ostringstream o; o<<v; return o.str(); }
static std::string VizStr(const std::string& v){ return vizQuote(v); }
static std::string VizStr(const char* v){ return vizQuote(v ? v : ""); }
static std::string VizStr(char v){ return std::string("'")+v+"'"; }
static std::string VizStr(bool v){ return v?"true":"false"; }
template<typename T> std::string VizStr(const std::vector<T>& v){
  std::string o="["; for(size_t i=0;i<v.size();++i){ if(i)o+=", "; o+=VizStr(v[i]); } o+="]"; return o;
}
template<typename A,typename B> std::string VizStr(const std::pair<A,B>& p){
  return "("+VizStr(p.first)+", "+VizStr(p.second)+")";
}
template<typename K,typename V> std::string VizStr(const std::map<K,V>& m){
  std::string o="{"; bool f=true; for(const auto& kv:m){ if(!f)o+=", "; f=false; o+=VizStr(kv.first)+": "+VizStr(kv.second);} o+="}"; return o;
}
template<typename K,typename V> std::string VizStr(const std::unordered_map<K,V>& m){
  std::string o="{"; bool f=true; for(const auto& kv:m){ if(!f)o+=", "; f=false; o+=VizStr(kv.first)+": "+VizStr(kv.second);} o+="}"; return o;
}
template<typename T> std::string VizStr(const std::set<T>& m){
  std::string o="{"; bool f=true; for(const auto& x:m){ if(!f)o+=", "; f=false; o+=VizStr(x);} o+="}"; return o;
}

struct VizKV { const char* n; std::string v; };
static int __viz_count = 0;
static void __viz_snap(int line, std::initializer_list<VizKV> items){
  if (__viz_count++ > MAX_STEPS_PLACEHOLDER) return;
  std::cerr << "__VIZ__|" << line << "|" << items.size();
  for (const auto& it : items) std::cerr << "|" << it.n << "|" << it.v.size() << "|" << it.v;
  std::cerr << "\n";
}
""".replace("MAX_STEPS_PLACEHOLDER", str(MAX_STEPS))


# ---------------------------------------------------------------------------
# 插桩器:逐行扫描,追踪作用域与变量声明,在语句后注入 __viz_snap
# ---------------------------------------------------------------------------
TYPE_RE = re.compile(
    r'\b('
    r'int|long\s+long|long|short|char|bool|float|double|size_t|'
    r'unsigned(?:\s+(?:int|char|short|long))?|signed(?:\s+(?:int|char|short|long))?|auto|string|'
    r'vector\s*<[^;=()]*?>|unordered_map\s*<[^;=()]*?>|'
    r'map\s*<[^;=()]*?>|unordered_set\s*<[^;=()]*?>|set\s*<[^;=()]*?>|'
    r'pair\s*<[^;=()]*?>|queue\s*<[^;=()]*?>|stack\s*<[^;=()]*?>|deque\s*<[^;=()]*?>'
    r')\s+(?:&&|&|\*)?\s*([A-Za-z_]\w*)'
)


def strip_literals(line):
    """把字符串/字符字面量和行注释替换成空格,保留结构,便于数括号和找声明。"""
    out = []
    i = 0
    n = len(line)
    while i < n:
        c = line[i]
        if c == '/' and i + 1 < n and line[i + 1] == '/':
            break
        if c == '"' or c == "'":
            q = c
            out.append(' ')
            i += 1
            while i < n:
                if line[i] == '\\':
                    out.append(' ')
                    i += 2
                    continue
                if line[i] == q:
                    out.append(' ')
                    i += 1
                    break
                out.append(' ')
                i += 1
            continue
        out.append(c)
        i += 1
    return ''.join(out)


def _split_top_commas(s):
    """按顶层逗号切分(忽略 <> () [] {} 内部的逗号)。"""
    out, cur = [], []
    depth = 0
    for c in s:
        if c in '<([{':
            depth += 1
        elif c in '>)]}':
            depth = max(0, depth - 1)
        if c == ',' and depth == 0:
            out.append(''.join(cur))
            cur = []
        else:
            cur.append(c)
    out.append(''.join(cur))
    return out


TYPE_WORDS = {'int','long','short','char','bool','float','double','size_t',
              'unsigned','signed','auto','string','const','vector',
              'unordered_map','map','set','unordered_set','pair','queue','stack','deque'}


def find_declarations(code, min_depth):
    """在当前行中找到变量声明(含一行多变量: int a=1, b=2;)。min_depth>0 表示已在函数体内。"""
    if min_depth <= 0:
        return []
    names = []
    for m in TYPE_RE.finditer(code):
        ty, name = m.group(1), m.group(2)
        # 排除紧跟 '(' 的:函数调用/函数签名,不是变量
        rest = code[m.end():].lstrip()
        if rest.startswith('('):
            continue
        # 排除类型词本身被误判(如 "(unsigned char)" 强转里 char 被当成变量)
        if name in TYPE_WORDS or name in ('const', 'return', 'if', 'else', 'for', 'while'):
            continue
        names.append(name)
        # 处理同一声明语句里逗号分隔的后续变量: int a=1, b=2, c=3;
        # 从首个 initializer 之后按顶层逗号切分,每段取首个标识符作为变量名
        tail = code[m.end():]
        for seg in _split_top_commas(tail)[1:]:
            seg = seg.strip()
            # 去掉初始化 = ... 部分,只留声明符
            decl = re.split(r'=', seg, maxsplit=1)[0].strip()
            # 声明符可能是 "int b" / "*p" / "b" 等,取最后一个标识符
            idents = re.findall(r'[A-Za-z_]\w*', decl)
            # 排除类型关键字,取最后的标识符
            cands = [x for x in idents if x not in TYPE_WORDS]
            if cands and cands[-1] not in ('const','return','if','else','for','while'):
                names.append(cands[-1])
    return names


def collect_vars(scopes):
    """合并所有作用域的可见变量,内层同名覆盖外层,保持插入顺序。"""
    order = []
    table = {}
    for scope in scopes:
        for name in scope:
            if name not in table:
                order.append(name)
            table[name] = name
    return order


def instrument(src, watch=None):
    """返回插桩后的 C++ 源码。watch: 用户额外想监视的变量名列表。"""
    watch = [w for w in (watch or []) if re.fullmatch(r'[A-Za-z_]\w*', str(w))]
    watch_set = set(watch)
    lines = src.split('\n')

    out = []
    scopes = []
    pending_decls = []  # 控制行(for/if...)里的声明,暂存到其块开始处
    for raw_line_no, raw in enumerate(lines, 1):
        code = strip_literals(raw)
        stripped = code.strip()
        out.append(raw)

        if not stripped or stripped.startswith('#'):
            continue

        opens = code.count('{')
        closes = code.count('}')

        # 纯 } 行:只关闭作用域,不快照(避免冗余)
        only_close = closes > 0 and opens == 0 and not re.search(r'\w', stripped.replace('}', ''))
        if closes:
            for _ in range(closes):
                if scopes:
                    scopes.pop()
            if only_close:
                continue

        # 控制行(条件/循环/else 分支头,本行不开块)后面不能插语句,
        # 否则会割裂 if-else 配对、或改变 for/while 循环体,一律跳过。
        is_control = bool(re.match(r'\b(for|if|else|while|switch|do)\b', stripped)) and opens == 0

        # 收集本行声明(for 的 i 等)
        decls = find_declarations(code, len(scopes))
        # 函数签名行:把形参(如 vector<int>& nums)也注册进即将开始的方法作用域
        if opens > 0 and '(' in code and ')' in code and re.search(r'\w+\s*\([^)]*\)\s*\{?\s*$', code):
            params = re.search(r'\(([^)]*)\)', code).group(1)
            # 按顶层逗号切分(忽略 <> 内逗号),每段取末尾标识符作为参数名
            segs, buf, depth = [], '', 0
            for ch in params:
                if ch == '<':
                    depth += 1
                elif ch == '>':
                    depth = max(0, depth - 1)
                if ch == ',' and depth == 0:
                    segs.append(buf)
                    buf = ''
                else:
                    buf += ch
            if buf.strip():
                segs.append(buf)
            for seg in segs:
                ids = re.findall(r'[A-Za-z_]\w*', seg)
                # 排除类型关键字,取最后一个标识符
                kw = {'int','long','short','char','bool','float','double','string',
                      'vector','unordered_map','map','set','unsigned','auto','const'}
                names = [x for x in ids if x not in kw]
                if names:
                    decls.append(names[-1])
        for _ in range(opens):
            scopes.append([])

        if is_control:
            # 单行控制体(如 "for(...) stmt;" / "if(...) stmt;")不开块,
            # 其声明(如 for 的 i)只在该语句内有效,不进 pending,否则会泄漏到
            # 后续作用域被快照 -> 编译时 undeclared identifier。
            has_inline_body = bool(re.search(r'\)\s*\S', code))
            if not has_inline_body:
                pending_decls.extend(decls)   # 归到即将开始的块
        elif scopes:
            for d in decls + pending_decls:
                if d not in scopes[-1]:
                    scopes[-1].append(d)
            pending_decls = []

        if is_control:
            continue  # 控制行本身不插快照

        # 普通语句行(含 ; 或以 { 开块)插快照
        is_stmt = (';' in code) or opens > 0 or bool(
            re.match(r'\b(do|else|return|case)\b', stripped)
        )
        if is_stmt:
            vars_ = collect_vars(scopes)
            # 追加用户额外监视的变量:只注入当前作用域已声明的,避免引用未声明变量导致编译失败
            if watch_set:
                visible = set(vars_)
                for w in watch:
                    if w in visible and w not in vars_:
                        vars_.append(w)
            if vars_:
                line_no = raw_line_no  # 用原始源码行号,前端据此高亮
                pairs = ', '.join('{"%s", VizStr(%s)}' % (v, v) for v in vars_)
                indent = re.match(r'\s*', raw).group(0)
                out.append('%s__viz_snap(%d, {%s});' % (indent, line_no, pairs))

    # 最后把 support 代码插入到最后一个 #include 之后(不参与插桩)
    result = out
    last_include = -1
    for i, l in enumerate(result):
        if l.lstrip().startswith('#include'):
            last_include = i
    support_lines = SUPPORT_CPP.strip('\n').split('\n')
    if last_include >= 0:
        result[last_include + 1:last_include + 1] = support_lines
    else:
        result = support_lines + result

    return '\n'.join(result)


# ---------------------------------------------------------------------------
# 解析快照输出
# ---------------------------------------------------------------------------
def parse_snap(line):
    prefix = '__VIZ__|'
    if not line.startswith(prefix):
        return None
    pos = len(prefix)

    def read_until(sep):
        nonlocal pos
        j = line.find(sep, pos)
        if j < 0:
            return None
        s = line[pos:j]
        pos = j + 1
        return s

    ln = read_until('|')
    cnt = read_until('|')
    if ln is None or cnt is None:
        return None
    try:
        line_no = int(ln)
        count = int(cnt)
    except ValueError:
        return None
    variables = {}
    for _ in range(count):
        name = read_until('|')
        length = read_until('|')
        if name is None or length is None:
            break
        try:
            L = int(length)
        except ValueError:
            break
        val = line[pos:pos + L]
        pos += L + 1
        variables[name] = val
    return {'line': line_no, 'vars': variables}


# ---------------------------------------------------------------------------
# 执行:插桩 -> 编译 -> 运行 -> 解析
# ---------------------------------------------------------------------------
def trace(code, watch=None):
    if not code or not code.strip():
        raise ValueError('代码为空')

    instrumented = instrument(code, watch)
    with tempfile.TemporaryDirectory(prefix='lcviz_') as td:
        src_path = os.path.join(td, 'main.cpp')
        exe_path = os.path.join(td, 'main')
        with open(src_path, 'w', encoding='utf-8') as f:
            f.write(instrumented)

        comp = subprocess.run(
            ['g++', '-std=c++17', '-O0', '-o', exe_path, src_path],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30
        )
        if comp.returncode != 0:
            err = comp.stderr.strip()
            raise RuntimeError('编译失败:\n' + err[:2000])

        run = subprocess.run(
            [exe_path], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, timeout=RUN_TIMEOUT
        )

    steps = []
    for line in run.stderr.splitlines():
        s = parse_snap(line)
        if s:
            steps.append(s)
            if len(steps) >= MAX_STEPS:
                break

    # 原始程序的正常输出(去掉快照行)
    prog_out = '\n'.join(
        l for l in run.stdout.splitlines() if not l.startswith('__VIZ__')
    ).strip()

    return {
        'steps': steps,
        'output': prog_out,
        'count': len(steps),
        'instrumented': instrumented,
        'source': code,
    }


# ---------------------------------------------------------------------------
# HTTP 服务
# ---------------------------------------------------------------------------
class ReusableTCPServer(socketserver.TCPServer):
    allow_reuse_address = True


class Handler(http.server.BaseHTTPRequestHandler):
    def _send(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(200, {'ok': True})

    def do_GET(self):
        if self.path.startswith('/ping'):
            self._send(200, {'ok': True, 'service': 'lcviz', 'version': 1})
        else:
            self._send(404, {'error': 'not found'})

    def do_POST(self):
        if not self.path.startswith('/trace'):
            self._send(404, {'error': 'not found'})
            return
        try:
            length = int(self.headers.get('Content-Length', 0))
            data = json.loads(self.rfile.read(length).decode('utf-8'))
            watch = data.get('watch', [])
            if not isinstance(watch, list):
                watch = []
            result = trace(data.get('code', ''), watch)
            self._send(200, {'ok': True, **result})
        except subprocess.TimeoutExpired:
            self._send(200, {'ok': False, 'error': '运行超时(可能死循环或用例过大)'})
        except RuntimeError as e:
            self._send(200, {'ok': False, 'error': str(e)})
        except Exception as e:
            self._send(200, {'ok': False, 'error': str(e)})

    def log_message(self, fmt, *args):
        pass  # 静默


def main():
    port = PORT
    if len(sys.argv) > 1:
        try:
            port = int(sys.argv[1])
        except ValueError:
            pass
    with ReusableTCPServer(('127.0.0.1', port), Handler) as httpd:
        print('LCViz 服务已启动: http://127.0.0.1:%d  (Ctrl+C 停止)' % port, flush=True)
        httpd.serve_forever()


if __name__ == '__main__':
    main()
