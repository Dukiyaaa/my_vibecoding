#!/bin/bash
# 双击运行：启动 LeetCode 就地可视化的本地执行服务
# 自动定位到本脚本所在目录，仓库 clone 到任何位置都能直接运行
SERVER_DIR="$(cd "$(dirname "$0")" && pwd)"

PORT=17890
# 若已在运行就不再重复启动
if curl -s "http://127.0.0.1:$PORT/ping" >/dev/null 2>&1; then
  echo "✅ 可视化服务已经在运行（端口 $PORT），无需重复启动。"
  echo "浏览器里直接用即可。按回车关闭本窗口。"
  read
  exit 0
fi

echo "🚀 正在启动 LeetCode 就地可视化服务..."
echo "   服务地址：http://127.0.0.1:$PORT"
echo "   保持本窗口开着；不用时按 Ctrl+C 停止。"
echo "-------------------------------------------"

# 优先用 python3
PY=$(command -v python3 || command -v python)
if [ -z "$PY" ]; then
  echo "❌ 没找到 python3，请先安装 Python 3。"
  read
  exit 1
fi

"$PY" "$SERVER_DIR/lcviz_server.py" "$PORT"
