@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0configure-eas.ps1" %*
if errorlevel 1 (
  echo.
  echo EAS 发布环境配置失败，请查看上面的错误信息。
  exit /b 1
)
endlocal
