param(
  [string]$ApiUrl,
  [switch]$OfflinePreview,
  [ValidateSet('development', 'preview', 'production')]
  [string[]]$Environments = @('development', 'preview', 'production')
)

$ErrorActionPreference = 'Stop'
$mobileRoot = Split-Path -Parent $PSScriptRoot
Set-Location $mobileRoot

function Invoke-Eas([string[]]$Arguments) {
  $easArguments = @('eas-cli@latest') + $Arguments
  & npx @easArguments
  if ($LASTEXITCODE -ne 0) {
    throw "EAS 命令执行失败，退出码 $LASTEXITCODE。"
  }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw '未找到 Node.js。请安装 Node.js 20 或更高版本。' }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw '未找到 npm。请确认 Node.js 安装已加入 PATH。' }
if ([string]::IsNullOrWhiteSpace($ApiUrl) -and -not $OfflinePreview) {
  throw '请传入 -ApiUrl 或使用 -OfflinePreview。'
}

& npx eas-cli@latest whoami
if ($LASTEXITCODE -ne 0) {
  if ($env:EXPO_TOKEN -or $env:CI) {
    throw 'EAS 身份验证失败。请配置有效的 EXPO_TOKEN，或先在交互式终端登录 Expo。'
  }
  Write-Host '请在打开的 Expo 登录流程中完成身份验证。' -ForegroundColor Cyan
  Invoke-Eas @('login')
}

$appConfig = Get-Content -Raw 'app.json' | ConvertFrom-Json
$projectId = $null
if ($appConfig.expo.extra -and $appConfig.expo.extra.eas) {
  $projectId = $appConfig.expo.extra.eas.projectId
}
if ([string]::IsNullOrWhiteSpace($projectId)) {
  if ($env:CI) {
    throw '当前 EAS 项目尚未初始化。请先在交互式终端运行 scripts/configure-eas.cmd -ApiUrl https://你的服务域名。'
  }
  Write-Host '尚未关联 EAS 项目，启动交互式项目初始化。' -ForegroundColor Cyan
  Invoke-Eas @('init')
  $appConfig = Get-Content -Raw 'app.json' | ConvertFrom-Json
  if ($appConfig.expo.extra -and $appConfig.expo.extra.eas) {
    $projectId = $appConfig.expo.extra.eas.projectId
  }
  if ([string]::IsNullOrWhiteSpace($projectId)) {
    throw 'EAS 项目初始化未写入 projectId，请检查 app.json 后重试。'
  }
}

if ($OfflinePreview) {
  Write-Host '将使用 preview-offline 构建 profile 覆盖 API 地址，不修改 EAS 远程环境变量。' -ForegroundColor Cyan
}

foreach ($environment in $Environments) {
  if ($OfflinePreview) { continue }
  $value = $ApiUrl.TrimEnd('/')
  Write-Host "配置 EAS $environment 环境中的 EXPO_PUBLIC_API_URL。" -ForegroundColor Cyan
  Invoke-Eas @(
    'env:set',
    '--name', 'EXPO_PUBLIC_API_URL',
    '--value', $value,
    '--environment', $environment,
    '--visibility', 'plaintext',
    '--non-interactive'
  )
}

Write-Host 'EAS 项目和构建环境配置完成。' -ForegroundColor Green
