@echo off
setlocal
title QuestBoard - Offline Demo
pushd "%~dp0.." || exit /b 1
node src/demo.mjs --open
if errorlevel 1 pause
popd
