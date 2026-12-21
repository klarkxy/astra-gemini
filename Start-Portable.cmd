@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0runtime" || exit /b 1
if not exist "node.exe" (
  echo Missing bundled Node.js. Extract the complete ZIP and retry.
  pause
  exit /b 1
)
set "PATH=%CD%;%SystemRoot%\System32;%PATH%"
if /i not "%ASTRA_MODE%"=="installed" set "ASTRA_MODE=portable"
"%SystemRoot%\System32\where.exe" git.exe >nul 2>&1
if errorlevel 1 (
  echo Git is optional for reading. Install https://git-scm.com/download/win for patches and Git SDKs.
  echo Press any key to continue without Git.
  pause >nul
)
start "" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0tray.ps1" -PortableInstance
