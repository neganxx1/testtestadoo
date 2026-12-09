@echo off
setlocal EnableExtensions
title EVUFLIX
cd /d "%~dp0"

set "PORT=%~1"
if "%PORT%"=="" set "PORT=3000"

where node >nul 2>nul
if errorlevel 1 (
    echo Node.js 20 or newer is required. Install it from https://nodejs.org/
    pause
    exit /b 1
)

if not exist "node_modules\torrent-stream\index.js" (
    echo Installing EVUFLIX dependencies...
    call npm install --no-fund --no-audit
    if errorlevel 1 (
        echo Dependency installation failed.
        pause
        exit /b 1
    )
)

if not exist "node_modules\ffmpeg-static\ffmpeg.exe" (
    echo Preparing FFmpeg...
    call npm rebuild ffmpeg-static
    if errorlevel 1 (
        echo FFmpeg could not be prepared.
        pause
        exit /b 1
    )
)

echo EVUFLIX: http://localhost:%PORT%/
echo Keep this window open while watching. Ctrl+C stops the service.
start "" "http://localhost:%PORT%/"
node server.cjs %PORT%

echo.
echo EVUFLIX stopped.
pause
endlocal
