@echo off
setlocal DisableDelayedExpansion
start "" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0tray.ps1"
if errorlevel 1 (
  echo Cannot start Windows PowerShell. Check the installation and try again.
  pause
  exit /b 1
)
