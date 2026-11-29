@echo off
chcp 65001 >nul 2>&1
title OwnClass v3 可视化运维控制台
cd /d "%~dp0"

where node >nul 2>&1
if %errorlevel% neq 0 (
  echo ============================================================
  echo [提示] 未检测到 Node.js 运行环境！
  echo 请先前往 https://nodejs.org 下载并安装 Node.js ^(推荐 LTS 20+ 版本^)，
  echo 安装完成后再次双击本文件即可启动可视化控制台。
  echo ============================================================
  pause
  exit /b 1
)

echo 正在启动 OwnClass v3 可视化运维控制台并自动打开浏览器...
node ops/ops-server.mjs --open
if %errorlevel% neq 0 (
  echo.
  echo [提示] 控制台异常退出，请查看上方报错信息。
  pause
)
