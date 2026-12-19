#!/usr/bin/env python3
"""AutoDL 抢卡助手 —— 本地邮件桥。

油猴脚本抢到卡/发现闲卡后，会向本机 HTTP 服务 POST 一封邮件请求，这里用 SMTP 发出去
（浏览器脚本无法直接连 SMTP：没有凭据，且跨域不被允许）。

环境变量：
  SMTP_USER    发件邮箱（必填，除非 MAIL_DRY=1）
  SMTP_PASS    邮箱授权码（不是登录密码；必填，除非 MAIL_DRY=1）
  SMTP_HOST    SMTP 服务器，默认 smtp.qq.com
  SMTP_PORT    SMTP 端口，默认 465；465 用 SSL，其它端口用 STARTTLS
  MAIL_TO      收件邮箱，默认同 SMTP_USER
  MAIL_PORT    本地监听端口，默认 8765
  MAIL_DRY=1   只打印不真发（自测链路用）
  ALLOWED_ORIGIN 允许的来源，默认 https://www.autodl.com

启动示例：
  SMTP_USER=you@example.com SMTP_PASS=你的授权码 python3 autodl-mail-bridge.py

自测（另开终端）：
  curl -s -X POST http://127.0.0.1:8765/send \
       -H 'Origin: https://www.autodl.com' -H 'Content-Type: text/plain' \
       -d '{"subject":"测试","text":"bridge ok"}'

安全：只监听 127.0.0.1；只接受 Origin 为 ALLOWED_ORIGIN 的 POST /send
（浏览器会自动带 Origin，网页无法伪造；不对任何远程 Open 端口）。
"""

import json
import os
import smtplib
import ssl
from email.message import EmailMessage
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SMTP_HOST = os.environ.get("SMTP_HOST", "smtp.qq.com")
SMTP_PORT = int(os.environ.get("SMTP_PORT", "465"))
SMTP_USER = os.environ.get("SMTP_USER", "")
SMTP_PASS = os.environ.get("SMTP_PASS", "")
MAIL_TO = os.environ.get("MAIL_TO", "") or SMTP_USER
BIND_PORT = int(os.environ.get("MAIL_PORT", "8765"))
ALLOWED_ORIGIN = os.environ.get("ALLOWED_ORIGIN", "https://www.autodl.com")
DRY = os.environ.get("MAIL_DRY") == "1"


def send_mail(subject: str, text: str) -> None:
    if DRY:
        print(f"[dry-run] 邮件: {subject}\n{text}")
        return
    msg = EmailMessage()
    msg["From"] = SMTP_USER
    msg["To"] = MAIL_TO
    msg["Subject"] = subject
    msg.set_content(text)
    ctx = ssl.create_default_context()
    if SMTP_PORT == 465:
        with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, context=ctx, timeout=30) as server:
            server.login(SMTP_USER, SMTP_PASS)
            server.send_message(msg)
    else:
        with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=30) as server:
            server.starttls(context=ctx)
            server.login(SMTP_USER, SMTP_PASS)
            server.send_message(msg)
    print(f"已发送: {subject}")


class Handler(BaseHTTPRequestHandler):
    server_version = "autodl-mail-bridge"

    def log_message(self, *args):  # 安静点
        pass

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", ALLOWED_ORIGIN)
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _reply(self, code: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self._cors()
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_POST(self):
        if self.path != "/send":
            return self._reply(404, {"ok": False, "error": "not found"})
        origin = self.headers.get("Origin", "")
        if origin != ALLOWED_ORIGIN:
            return self._reply(403, {"ok": False, "error": "origin not allowed: " + origin})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            data = json.loads(self.rfile.read(n) or b"{}")
        except Exception as exc:
            return self._reply(400, {"ok": False, "error": "bad json: " + str(exc)})
        subject = str(data.get("subject") or "AutoDL 抢卡通知")[:200]
        text = str(data.get("text") or "")[:4000]
        try:
            send_mail(subject, text)
        except Exception as exc:
            return self._reply(500, {"ok": False, "error": str(exc)})
        return self._reply(200, {"ok": True})


def main():
    if not DRY:
        if not SMTP_USER or not SMTP_PASS:
            raise SystemExit("缺少 SMTP_USER / SMTP_PASS 环境变量（或设 MAIL_DRY=1 只做打印自测）")
        try:
            send_mail("AutoDL 邮件桥自检", "邮件桥已启动")
        except Exception as exc:
            raise SystemExit(f"启动自检发信失败: {exc}")
    srv = ThreadingHTTPServer(("127.0.0.1", BIND_PORT), Handler)
    print(f"邮件桥已启动 http://127.0.0.1:{BIND_PORT}/send  ->  {MAIL_TO}  (SMTP {SMTP_HOST}:{SMTP_PORT})")
    if DRY:
        print("（MAIL_DRY=1：只打印，不真发）")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
