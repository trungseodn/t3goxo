@echo off
set "PATH=%SystemRoot%\System32;%SystemRoot%;%PATH%"
chcp 65001 >nul
cd /d "%~dp0"
title ZTTeam - Mo 3 trinh duyet Muse US

echo [1] Mo 3 Chrome (Port 9250, 9251, 9252)...
for %%N in (1 2 3) do call "%~dp0start_chrome_muse_us.bat" %%N
echo.
echo ========================================================
echo   Moi cua so Chrome: tab 1 phai la "country": "US",
echo   tab 2 dang nhap Muse (chi can lan dau).
echo   Xong ca 3 thi bam phim bat ky de chay 3 worker.
echo ========================================================
pause
for %%N in (1 2 3) do start "Muse Worker US-%%N" cmd /k "%~dp0start_muse_worker_us.bat" %%N
