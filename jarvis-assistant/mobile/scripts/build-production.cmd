@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0build-production.ps1" %*
if errorlevel 1 (
  echo.
  echo 生产 AAB 构建失败，请查看上面的错误信息。
  exit /b 1
)
endlocal
