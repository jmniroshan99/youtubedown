@echo off
setlocal
cd /d "%~dp0"
node scripts\diagnose.mjs --local
echo See START_HERE.md for NestJS configuration. Run start.bat after setup.
pause
