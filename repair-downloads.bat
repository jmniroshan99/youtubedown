@echo off
setlocal
cd /d "%~dp0"
call npm run media:setup --prefix backend
if errorlevel 1 exit /b 1
call npm run build
if errorlevel 1 exit /b 1
echo Restart with start.bat, or redeploy Netlify.
pause
