param(
  [string]$ApiUrl = $env:EXPO_PUBLIC_API_URL,
  [switch]$AllowLocalFallback,
  [switch]$SkipChecks,
  [switch]$Wait,
  [switch]$NoWait
)

$ErrorActionPreference = 'Stop'
$mobileRoot = Split-Path -Parent $PSScriptRoot
Set-Location $mobileRoot

function Invoke-Checked([string]$Command, [string[]]$Arguments) {
  Write-Host "`n> $Command $($Arguments -join ' ')" -ForegroundColor DarkGray
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "命令执行失败，退出码 $LASTEXITCODE。"
  }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw '未找到 Node.js。请安装 Node.js 20 或更高版本。' }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw '未找到 npm。请确认 Node.js 安装已加入 PATH。' }

Invoke-Checked 'npm' @('ci')

if ([string]::IsNullOrWhiteSpace($ApiUrl) -and -not $AllowLocalFallback) {
  if ($env:CI -or $env:EXPO_TOKEN) {
    throw '请设置 EXPO_PUBLIC_API_URL，或传入 -ApiUrl。'
  }
  $ApiUrl = Read-Host '请输入已部署的模型服务 API 基础地址'
}

if ([string]::IsNullOrWhiteSpace($ApiUrl)) {
  if (-not $AllowLocalFallback) { throw '请设置 EXPO_PUBLIC_API_URL，或传入 -ApiUrl。' }
  Write-Warning '此 APK 将使用本地流程草案，不连接真实模型服务。'
  & (Join-Path $PSScriptRoot 'configure-eas.ps1') -OfflinePreview
  $profile = 'preview-offline'
} else {
  $ApiUrl = $ApiUrl.TrimEnd('/')
  $env:EXPO_PUBLIC_API_URL = $ApiUrl
  & (Join-Path $PSScriptRoot 'configure-eas.ps1') -ApiUrl $ApiUrl -Environments @('preview')
  $profile = 'preview'
}
if (-not $?) {
  throw 'EAS 项目或环境变量配置失败。'
}

if (-not $SkipChecks) {
  Invoke-Checked 'npx' @('expo', 'config', '--type', 'public', '--json')
  Invoke-Checked 'npm' @('run', 'lint')
  Invoke-Checked 'npm' @('run', 'typecheck')
  Invoke-Checked 'npx' @('expo-doctor')
}

Write-Host "`n开始构建 Android APK。首次构建可能需要登录 Expo、创建项目并生成 Android 签名凭据。" -ForegroundColor Cyan
$easArgs = @('eas-cli@latest', 'build', '--platform', 'android', '--profile', $profile)
if ($NoWait) { $easArgs += '--no-wait' } else { $easArgs += '--wait' }
if ($env:CI -or $env:EXPO_TOKEN) { $easArgs += '--non-interactive' }
Invoke-Checked 'npx' $easArgs

if ($NoWait) {
  Write-Host "`nAPK 构建任务已提交。运行 npx eas-cli@latest build:list --platform android 查看结果。" -ForegroundColor Green
} else {
  Write-Host "`nAPK 构建完成。EAS 输出中包含安装包下载地址。" -ForegroundColor Green
}
