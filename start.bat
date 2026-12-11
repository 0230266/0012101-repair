@echo off
chcp 936 >nul
setlocal
cd /d "%~dp0"

set "NODE_EXE="
for %%P in (node.exe) do if not "%%~$PATH:P"=="" set "NODE_EXE=%%~$PATH:P"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\nodejs\node.exe"

if not defined NODE_EXE (
  echo [ERROR] Node.js not found. Need Node.js 22 or newer: https://nodejs.org/
  pause
  exit /b 1
)

echo Starting workshop-repair ...
echo Board: http://127.0.0.1:8900/
start "" http://127.0.0.1:8900/
"%NODE_EXE%" --no-warnings server.js
pause
