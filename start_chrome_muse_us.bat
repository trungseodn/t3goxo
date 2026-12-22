@echo off
set "PATH=%SystemRoot%\System32;%SystemRoot%;%PATH%"
chcp 65001 >nul
cd /d "%~dp0"

:: Cach dung: start_chrome_muse_us.bat 1   (hoac 2, 3)
set "N=%~1"
if "%N%"=="" set "N=1"
set /a PORT=9249+%N%
set /a FWD_PORT=18800+%N%
title Chrome Muse US-%N% (Port %PORT%)

call "%~dp0muse_us_proxies.bat"
call set "US_PROXY=%%US_PROXY_%N%%%"

set "CHROME_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME_PATH%" set "CHROME_PATH=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME_PATH%" set "CHROME_PATH=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"

set "P_DIR=%LOCALAPPDATA%\Google\Chrome_Muse_US%N%"
set "FLAGS=--remote-allow-origins=* --no-first-run --no-default-browser-check --lang=en-US --accept-lang=en-US,en --force-webrtc-ip-handling-policy=disable_non_proxied_udp --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling"
set "PROXY_SHOW=CHUA DIEN - dang dung mang hien tai!"

if not defined US_PROXY goto :launch
set "PROXY_SHOW=%US_PROXY%"
echo %US_PROXY% | findstr "@" >nul
if errorlevel 1 (
    set "FLAGS=%FLAGS% --proxy-server=%US_PROXY%"
    goto :launch
)
:: Proxy co user/pass: chay bo chuyen tiep cuc bo de Chrome khong hoi mat khau
for /f "tokens=2 delims=@" %%a in ("%US_PROXY%") do set "PROXY_SHOW=%%a (qua 127.0.0.1:%FWD_PORT%)"
netstat -ano | findstr "127.0.0.1:%FWD_PORT% " | findstr "LISTENING" >nul
if errorlevel 1 (
    start "Proxy US-%N% - KHONG TAT" /min node "%~dp0scripts\ztteam_proxy_forwarder.js" --listen=%FWD_PORT% --upstream=%US_PROXY%
    timeout /t 2 /nobreak >nul
)
set "FLAGS=%FLAGS% --proxy-server=http://127.0.0.1:%FWD_PORT%"

:launch
echo ========================================================
echo   Chrome Muse US-%N%  (Port %PORT%)
echo   Profile: "%P_DIR%"
echo   Proxy  : %PROXY_SHOW%
echo ========================================================

node "%~dp0scripts\ztteam_chrome_prefs.js" "%P_DIR%"
start "Chrome Muse US-%N%" "%CHROME_PATH%" --remote-debugging-port=%PORT% %FLAGS% --user-data-dir="%P_DIR%" "https://ipinfo.io/json" "https://muse.ai/"
