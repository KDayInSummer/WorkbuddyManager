@echo off
chcp 65001 >nul
title WorkBuddy 账号管理器
cd /d "%~dp0"

set "ELECTRON=%~dp0node_modules\electron\dist\electron.exe"

if not exist "%ELECTRON%" (
  echo 首次运行，正在安装依赖（含 Electron 运行时，约 100MB）...
  call npm install --no-audit --no-fund
)

if not exist "%ELECTRON%" (
  echo 正在补齐 Electron 运行时...
  node "%~dp0node_modules\electron\install.js"
)

if not exist "%ELECTRON%" (
  echo.
  echo 启动失败：找不到 Electron 运行时。
  echo 请确认已安装 Node.js 18+，并在本目录执行 npm install 后重试。
  echo.
  pause
  exit /b 1
)

start "" "%ELECTRON%" "%CD%"
exit
