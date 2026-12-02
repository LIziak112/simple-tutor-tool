#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  # Check common macOS Homebrew / nvm Node paths when launched via Finder double-click
  for candidate in /opt/homebrew/bin /usr/local/bin "$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" 2>/dev/null | tail -n 1)/bin"; do
    if [ -x "$candidate/node" ]; then
      export PATH="$candidate:$PATH"
      break
    fi
  done
fi

if ! command -v node >/dev/null 2>&1; then
  echo "============================================================"
  echo "[提示] 未检测到 Node.js 运行环境！"
  echo "请先前往 https://nodejs.org 安装 Node.js (推荐 LTS 20+ 版本)。"
  echo "============================================================"
  read -r -p "按回车键关闭窗口..."
  exit 1
fi

echo "正在启动 OwnClass v3 可视化运维控制台并自动打开浏览器..."
node ops/ops-server.mjs --open
