<#
.SYNOPSIS
  GravityBox Windows x64 安全安装脚本（强制校验官方来源与 SHA-256）。
.DESCRIPTION
  从官方 GitHub Releases（Enzoo404/gravitybox）查询最新正式版或指定版本，
  下载 GravityBox-<version>-win-x64-setup.exe 及其 .sha256 校验文件，
  完成格式、文件名与本地 SHA-256 哈希严格比对后才启动用户级安装器（无需管理员权限）。
.PARAMETER Version
  可选，指定要安装的正式版本号（如 1.3.0，不含或含前缀 v 均可）；留空则自动查询最新正式版。
.PARAMETER Silent
  可选，向 NSIS 安装器传入 /S 执行静默安装至默认用户目录 %LOCALAPPDATA%\Programs\GravityBox。
#>
[CmdletBinding()]
param(
  [string]$Version = '',
  [switch]$Silent
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if (-not [Environment]::Is64BitOperatingSystem) {
  throw 'GravityBox Windows 仅支持 64 位 (x64) 操作系统。'
}

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$repo = 'Enzoo404/gravitybox'
$downloadPrefix = "https://github.com/$repo/releases/download/"
$apiHeaders = @{
  'User-Agent' = 'GravityBox-Installer'
  'Accept'     = 'application/vnd.github+json'
}
$downloadHeaders = @{
  'User-Agent' = 'GravityBox-Installer'
}

$normalizedVersion = $Version.Trim().TrimStart('v', 'V')
if ($normalizedVersion) {
  if ($normalizedVersion -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') {
    throw "无效的版本号格式：$Version（期望如 1.3.0）"
  }
  $apiUrl = "https://api.github.com/repos/$repo/releases/tags/v$normalizedVersion"
} else {
  $apiUrl = "https://api.github.com/repos/$repo/releases/latest"
}

Write-Host "正在查询 GravityBox 官方发布信息 ($apiUrl)..."
$release = Invoke-RestMethod -Uri $apiUrl -Headers $apiHeaders -TimeoutSec 30

if (-not $release -or -not $release.assets) {
  throw '未能获取有效的 GitHub Release 资产列表，请稍后重试或前往 GitHub Releases 手动下载。'
}
if ($release.draft -or $release.prerelease) {
  throw "仅允许安装已公开正式版（拒绝草稿或预发布版本 $($release.tag_name)）。"
}

$exePattern = if ($normalizedVersion) {
  "^GravityBox-$([regex]::Escape($normalizedVersion))-win-x64-setup\.exe$"
} else {
  '^GravityBox-\d+\.\d+\.\d+-win-x64-setup\.exe$'
}

$exeAsset = $release.assets | Where-Object { $_.name -match $exePattern } | Select-Object -First 1
if (-not $exeAsset) {
  throw "正式版 $($release.tag_name) 暂未附挂 Windows x64 安装程序，请前往 https://github.com/$repo/releases 查看或稍后再试。"
}

$shaAssetName = "$($exeAsset.name).sha256"
$shaAsset = $release.assets | Where-Object { $_.name -eq $shaAssetName } | Select-Object -First 1
if (-not $shaAsset) {
  throw "缺少配套校验文件 $shaAssetName，为保证安全已中止安装。"
}

if (
  -not $exeAsset.browser_download_url.StartsWith($downloadPrefix) -or
  -not $shaAsset.browser_download_url.StartsWith($downloadPrefix)
) {
  throw '检测到非官方 GitHub Releases 下载地址，已中止安装。'
}

$tempDir = Join-Path $env:TEMP ('gravitybox-install-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

try {
  $exePath = Join-Path $tempDir $exeAsset.name
  $shaPath = Join-Path $tempDir $shaAsset.name

  Write-Host "正在下载 $($exeAsset.name)..."
  Invoke-WebRequest -Uri $exeAsset.browser_download_url -OutFile $exePath -Headers $downloadHeaders -TimeoutSec 300 -UseBasicParsing
  Invoke-WebRequest -Uri $shaAsset.browser_download_url -OutFile $shaPath -Headers $downloadHeaders -TimeoutSec 30 -UseBasicParsing

  $sidecarLines = @(
    (Get-Content -Path $shaPath -Raw) -split "`r?`n" | Where-Object { $_.Trim() -ne '' }
  )
  if ($sidecarLines.Count -ne 1 -or $sidecarLines[0].Trim() -notmatch '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
    throw "校验文件 $shaAssetName 格式无效，已中止安装。"
  }

  $expectedHash = $Matches[1].ToLowerInvariant()
  $recordedFile = $Matches[2].Trim()
  if ($recordedFile -ne $exeAsset.name) {
    throw "校验文件记录的文件名 ($recordedFile) 与下载文件 ($($exeAsset.name)) 不一致，已中止安装。"
  }

  $actualHash = (Get-FileHash -Path $exePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) {
    Remove-Item -Path $exePath -Force -ErrorAction SilentlyContinue
    throw "SHA-256 校验失败（期望 $expectedHash，实际 $actualHash），已删除安装包并中止。"
  }

  Write-Host "SHA-256 校验通过 ($($actualHash.Substring(0, 12))...)，正在启动安装器..."
  Write-Host "提示：开源版安装包未做商业代码签名，如首次弹出 Windows Defender SmartScreen（Windows 已保护你的电脑），点击「更多信息 -> 仍要运行」即可。"
  if ($Silent) {
    $proc = Start-Process -FilePath $exePath -ArgumentList @('/S') -Wait -PassThru
  } else {
    $proc = Start-Process -FilePath $exePath -Wait -PassThru
  }
  if ($proc.ExitCode -ne 0) {
    throw "安装器退出异常（ExitCode=$($proc.ExitCode)）。"
  }
  Write-Host "GravityBox ($($release.tag_name)) 安装流程已完成。"
} finally {
  Remove-Item -Path $tempDir -Recurse -Force -ErrorAction SilentlyContinue
}
