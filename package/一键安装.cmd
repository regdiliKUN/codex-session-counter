@echo off
setlocal
chcp 65001 >nul
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0安装.ps1"
set "TASK_EXIT=%ERRORLEVEL%"
echo.
if not "%TASK_EXIT%"=="0" echo 安装未完成，请查看上方提示。
pause
exit /b %TASK_EXIT%
