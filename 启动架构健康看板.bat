@echo off
setlocal
chcp 65001 >nul
title OwnClass v3 架构健康看板
cd /d "%~dp0" || exit /b 1
set "PATH=%PATH%;%USERPROFILE%\.local\bin"
call npm.cmd run repowise:ui
if not errorlevel 1 exit /b 0
echo 看板启动失败，请查看上方输出。
pause
exit /b 1
