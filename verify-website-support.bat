@echo off
setlocal
cd /d "%~dp0"
call npm run check
if errorlevel 1 exit /b 1
echo Automated NestJS and frontend checks passed. See docs\NESTJS_VERIFICATION.md for hosted checks.
pause
