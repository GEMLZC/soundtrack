@echo off
setlocal enableextensions
chcp 65001 >nul
title musicdl Player + Tailscale Funnel

rem 一键启动器：播放器 + Tailscale Funnel（公网固定地址）
rem 用法：双击本文件；可选参数：端口（默认 5178）、--no-funnel（仅局域网）
rem 环境查找顺序：向上逐级找 musicdl-venv（本机工作区布局）→ 当前 venv → 系统 python
set "ROOT=%~dp0"

set "PY="
for %%D in ("%ROOT%." "%ROOT%.." "%ROOT%..\.." "%ROOT%..\..\.." "%ROOT%..\..\..\..") do (
  if not defined PY if exist "%%~fD\musicdl-venv\Scripts\python.exe" set "PY=%%~fD\musicdl-venv\Scripts\python.exe"
)
if not defined PY if exist "%ROOT%musicdl-venv\Scripts\python.exe" set "PY=%ROOT%musicdl-venv\Scripts\python.exe"
if not defined PY (
  for %%C in (python.exe) do if not defined PY set "PY=%%~$PATH:C"
)
if not defined PY (
  echo [x] 找不到 Python，请先按 README 安装 musicdl 与依赖环境。
  pause
  exit /b 1
)

echo.
echo   musicdl Music Player
echo   ============================================================
echo   Starting...
echo.

"%PY%" -u "%ROOT%start_musicdl_tunnel.py" %*

echo.
echo   Stopped.
pause
