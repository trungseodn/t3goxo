@echo off
set "PATH=%SystemRoot%\System32;%SystemRoot%;%PATH%"
chcp 65001 >nul
cd /d "%~dp0"

:: Cach dung: start_muse_worker_us.bat 1   (hoac 2, 3)
set "N=%~1"
if "%N%"=="" set "N=1"
set /a PORT=9249+%N%
title ZTTeam Muse Worker US-%N% (Port %PORT%)

netstat -ano | findstr ":%PORT% " >nul
if %errorlevel% neq 0 (
    echo [!] Chrome US-%N% chua mo - dang khoi dong...
    call "%~dp0start_chrome_muse_us.bat" %N%
    echo [!] Kiem tra tab ipinfo = US va dang nhap Muse, roi bam phim bat ky.
    pause
) else (
    echo [*] Chrome US-%N% dang chay tren Port %PORT%.
)

echo [*] Chay worker US-%N%...
node scripts/ztteam_muse_worker.js --target=https://t3.goxo.us --chrome-port=%PORT% --worker-name=US-%N%
pause
