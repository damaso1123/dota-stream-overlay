@echo off
setlocal
title Dota 2 Stream Overlay (keep this window open while streaming)
cd /d "%~dp0"

rem ---- find Node.js: bundled copy first, then installed copy ----
set "NODE="
if exist "runtime\node.exe" set "NODE=%~dp0runtime\node.exe"
if not defined NODE ( where node >nul 2>nul && set "NODE=node" )
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"

if not defined NODE (
  echo Node.js is needed once. Installing it now with Windows Package Manager...
  winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
  if exist "%ProgramFiles%\nodejs\node.exe" ( set "NODE=%ProgramFiles%\nodejs\node.exe" ) else (
    echo.
    echo Could not finish the automatic install. Please install the LTS version from https://nodejs.org
    echo and then double-click start.bat again.
    pause
    exit /b 1
  )
)

rem ---- run; exit code 42 means "an update was installed, start again" ----
:run
"%NODE%" server.js --auto-install --open
if %ERRORLEVEL%==42 goto run
echo.
echo The overlay app stopped. Press any key to close.
pause >nul
