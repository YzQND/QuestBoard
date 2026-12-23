@echo off
setlocal
chcp 65001 >nul
title QuestBoard
pushd "%~dp0" || exit /b 1
if exist ".questboard-preview" title QuestBoard - Preview
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >nul 2>&1
if errorlevel 1 (
  echo QuestBoard requires Node.js 24+ with npm on PATH. Install it and reopen this launcher.
  echo 请安装 Node.js 24 或更高版本，包含 npm 并加入 PATH，再重新双击启动。
  echo https://nodejs.org/en/download
  goto fail
)
node -e "require('./node_modules/sharp');require('./node_modules/lucide');require('./node_modules/markdown-it')" >nul 2>&1
if errorlevel 1 (
  where.exe npm.cmd >nul 2>&1
  if errorlevel 1 (
    echo npm is missing. Reinstall Node.js with npm and add it to PATH.
    echo 未找到 npm，请重新安装包含 npm 的 Node.js 并加入 PATH。
    echo https://nodejs.org/en/download
    goto fail
  )
  echo Installing QuestBoard dependencies...
  call npm.cmd ci --omit=dev --no-audit --no-fund
  if errorlevel 1 goto fail
)
if defined QUESTBOARD_NO_OPEN (
  node src/server.mjs
) else (
  node src/server.mjs --open
)
if errorlevel 1 goto fail
popd
exit /b 0

:fail
popd
pause
exit /b 1
