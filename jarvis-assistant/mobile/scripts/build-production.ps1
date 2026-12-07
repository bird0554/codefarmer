param(
  [string]$ApiUrl = $env:EXPO_PUBLIC_API_URL,
  [switch]$SkipChecks,
  [switch]$Wait,
  [switch]$NoWait
)

$ErrorActionPreference = 'Stop'
$mobileRoot = Split-Path -Parent $PSScriptRoot
Set-Location $mobileRoot

function Invoke-Checked([string]$Command, [string[]]$Arguments) {
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) { throw "命令执行失败，退出码 $LASTEXITCODE。" }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw '未找到 Node.js。请安装 Node.js 20 或更高版本。' }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw '未找到 npm。请确认 Node.js 安装已加入 PATH。' }
Invoke-Checked 'npm' @('ci')

if ([string]::IsNullOrWhiteSpace($ApiUrl)) {
  if ($env:CI -or $env:EXPO_TOKEN) { throw '生产构建要求 EXPO_PUBLIC_API_URL。' }
  $ApiUrl = Read-Host '请输入已部署的模型服务 API 基础地址'
}
if ([string]::IsNullOrWhiteSpace($ApiUrl)) { throw '生产构建要求 EXPO_PUBLIC_API_URL。' }
$ApiUrl = $ApiUrl.TrimEnd('/')
$env:EXPO_PUBLIC_API_URL = $ApiUrl

& (Join-Path $PSScriptRoot 'configure-eas.ps1') -ApiUrl $ApiUrl -Environments @('production')
if (-not $?) { throw 'EAS 项目或环境变量配置失败。' }

if (-not $SkipChecks) {
  Invoke-Checked 'npx' @('expo', 'config', '--type', 'public', '--json')
  Invoke-Checked 'npm' @('run', 'lint')
  Invoke-Checked 'npm' @('run', 'typecheck')
  Invoke-Checked 'npx' @('expo-doctor')
}

Write-Host '开始构建 Android App Bundle（AAB），用于 Google Play 发布。' -ForegroundColor Cyan
$easArgs = @('eas-cli@latest', 'build', '--platform', 'android', '--profile', 'production')
if ($NoWait) { $easArgs += '--no-wait' } else { $easArgs += '--wait' }
if ($env:CI -or $env:EXPO_TOKEN) { $easArgs += '--non-interactive' }
Invoke-Checked 'npx' $easArgs
