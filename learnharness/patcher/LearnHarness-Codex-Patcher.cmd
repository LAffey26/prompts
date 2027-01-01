@echo off
chcp 65001 >nul
setlocal
set "SCRIPT_DIR=%~dp0"
set "LH_EXE=%LOCALAPPDATA%\Programs\learnharness\LearnHarness.exe"

where node >nul 2>&1
if %errorlevel%==0 (
  node "%SCRIPT_DIR%patcher.mjs" %*
  goto :done
)

if exist "%LH_EXE%" (
  set "ELECTRON_RUN_AS_NODE=1"
  "%LH_EXE%" "%SCRIPT_DIR%patcher.mjs" %*
  goto :done
)

echo [ERROR] Neither Node.js nor LearnHarness.exe was found.
exit /b 1

:done
if "%~1"=="" (
  echo.
  pause
)
endlocal
