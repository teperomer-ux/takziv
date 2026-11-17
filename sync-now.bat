@echo off
setlocal
rem ---------------------------------------------------------------------------
rem  Takziv - local home sync
rem
rem  Syncs your bank and credit-card accounts from THIS PC (your Israeli home
rem  internet connection) straight into the live app. Isracard, Cal and Max
rem  block the cloud server's IP addresses, but not yours.
rem
rem    sync-now.bat                        sync every saved account
rem    sync-now.bat --connect isracard     add an account (asks for the login)
rem    sync-now.bat --show-browser         watch it work / type an SMS code
rem    sync-now.bat --install-schedule     run it every day at 08:00
rem    sync-now.bat --remove-schedule      stop the daily run
rem    sync-now.bat --help                 all options
rem ---------------------------------------------------------------------------
chcp 65001 >nul
set "TASK_NAME=Takziv daily sync"
set "SERVER_DIR=%~dp0server"
set "LOG_DIR=%SERVER_DIR%\logs"

if /i "%~1"=="--install-schedule" goto install_schedule
if /i "%~1"=="--remove-schedule" goto remove_schedule

set "SCHEDULED="
set "CODE="
if /i "%~1"=="--scheduled" set "SCHEDULED=1"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this again.
  set "CODE=1"
  goto done
)

cd /d "%SERVER_DIR%"

if not exist "node_modules" (
  echo First run: installing dependencies, this takes a few minutes...
  call npm install --no-fund --no-audit
  if errorlevel 1 goto done
)

rem One-time Google sign-in (the account that owns the takziv-25fd8 project).
if not exist "%APPDATA%\gcloud\application_default_credentials.json" (
  if defined SCHEDULED (
    echo No Google sign-in on this PC yet. Run sync-now.bat by double-click once first.
    set "CODE=1"
    goto done
  )
  where gcloud >nul 2>&1
  if errorlevel 1 (
    echo The Google Cloud CLI is needed once, to sign in.
    echo Install it from https://cloud.google.com/sdk/docs/install and run this again.
    set "CODE=1"
    goto done
  )
  echo.
  echo A browser will open. Sign in with the Google account that owns the Takziv project.
  echo.
  call gcloud auth application-default login
  if errorlevel 1 goto done
)

if defined SCHEDULED (
  if not exist "%LOG_DIR%" mkdir "%LOG_DIR%"
  >>"%LOG_DIR%\local-sync.log" echo.
  >>"%LOG_DIR%\local-sync.log" echo ===== %DATE% %TIME% =====
  call npm run --silent sync:local -- %* >>"%LOG_DIR%\local-sync.log" 2>&1
  goto done
)

call npm run --silent sync:local -- %*
goto done

:install_schedule
schtasks /Create /F /TN "%TASK_NAME%" /SC DAILY /ST 08:00 /TR "\"%~f0\" --scheduled"
if errorlevel 1 goto done
echo.
echo Done. The sync will run every day at 08:00 while you are signed in to Windows.
echo Results are written to: %LOG_DIR%\local-sync.log
echo To change the time: open Task Scheduler and edit "%TASK_NAME%".
goto done

:remove_schedule
schtasks /Delete /F /TN "%TASK_NAME%"
goto done

:done
if not defined CODE set "CODE=%ERRORLEVEL%"
if not defined SCHEDULED (
  echo.
  pause
)
exit /b %CODE%
