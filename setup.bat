@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 24, then run setup.bat again.
  pause
  exit /b 1
)
if not exist "backend\.env" copy "backend\.env.example" "backend\.env" >nul
if not exist "frontend\.env.local" copy "frontend\.env.example" "frontend\.env.local" >nul
call npm run setup
if errorlevel 1 (
  echo Setup failed. Read the error above.
  pause
  exit /b 1
)
echo Run start.bat for the local guest workspace. See START_HERE.md.
echo Configure cloud credentials only when testing cloud services or deploying Netlify.
pause
