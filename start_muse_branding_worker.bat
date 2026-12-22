@echo off
set "PATH=%SystemRoot%\System32;%SystemRoot%;%PATH%"
chcp 65001 >nul
title ZTTeam Muse Branding Worker (Port 9245) - t3.goxo.us
cd /d "%~dp0"

echo ========================================================
echo   ZTTeam Muse Branding Worker - Avatar va Cover (Port 9245)
echo   He thong: https://t3.goxo.us
echo ========================================================
echo.

:: Kiem tra neu Chrome chua bat tren Port 9245 thi tu dong khoi dong Chrome
netstat -ano | findstr ":9245 " >nul
if %errorlevel% neq 0 (
    echo [!] Phat hien Chrome Port 9245 chua mo.
    echo [!] Dang tu dong khoi chay cua so Chrome Muse Branding...
    start "" cmd /c start_chrome_branding_muse.bat
    echo [!] Cho Chrome khoi dong 4 giay...
    timeout /t 4 >nul
) else (
    echo [*] Chrome Debugger dang hoat dong tot tren Port 9245.
)

set "NODE_PATH=%~dp0node_modules;D:\projects\t3.goxo.us\node_modules;D:\projects\t6.goxo.us\node_modules;D:\projects\t4.goxo.us\node_modules;%NODE_PATH%"

echo.
echo [*] Bat dau chay Worker ket noi he thong...
node scripts/ztteam_muse_branding_worker.js --target=https://t3.goxo.us --chrome-port=9245 --worker-name=Branding-9245
pause
