# Downloads the pinned local neural speech recognition runtime (sherpa-onnx)
# and Chinese model (zipformer-ctc-small-zh-int8-2025-07-16) into
# desktop/build/voice (gitignored), so the app can bundle them via
# electron-builder extraResources as resources/voice.
#
# Downloaded archives are cached in %TEMP%\briefing-dl-voice-*.tar.bz2 (about
# 71 MiB) and reused while their SHA-256 matches; delete them to force a fresh
# download. -Force re-verifies and re-extracts even when build/voice is ready.
#
# ASCII-only on purpose: Windows PowerShell 5.1 reads BOM-less scripts as ANSI.
param(
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$desktopDir = Split-Path -Parent $PSScriptRoot
$voiceDir = Join-Path $desktopDir 'build\voice'
$binDir = Join-Path $voiceDir 'bin'
$modelDir = Join-Path $voiceDir 'model'

$runtimeUrl = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.5/sherpa-onnx-v1.13.5-win-x64-shared-MT-Release.tar.bz2'
$runtimeSha = '70B7193E40CE5C393A218C6383069A64CF6479962AE87CDC19373B8B57E3F285'
$modelUrl = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-zipformer-ctc-small-zh-int8-2025-07-16.tar.bz2'
$modelSha = '6A71C0CC442BA85AC1455CA23E4561E2A1EF18E55269A184A649D54E9CD0524C'

$targets = @(
  @{ Path = (Join-Path $binDir 'sherpa-onnx-offline.exe'); Length = 2413056; Sha = 'E56853808DE6CCFCAA9A8B86E017F19D7E278BB089C166F0C04934AF753C695B' },
  @{ Path = (Join-Path $binDir 'onnxruntime.dll'); Length = 17378304; Sha = 'B9F6713C3602A4742680A7E6A77E3F9AC4A676AD9447BCE609E53EFCDA795D7E' },
  @{ Path = (Join-Path $binDir 'onnxruntime_providers_shared.dll'); Length = 104960; Sha = '1F8B8EBFB07AAD2C692669BA77C45B5A24E72B9C708BC3F2BE4103FF29370C60' },
  @{ Path = (Join-Path $modelDir 'model.int8.onnx'); Length = 62666860; Sha = '32E5F17CC9A77D480F8D94BDA97B7CC7A40965B6651B35385813F561A74129C8' },
  @{ Path = (Join-Path $modelDir 'tokens.txt'); Length = 13366; Sha = '6FED8C6C248516F38E7FAA19404B57413E8CE259F1CBC1FA4AEBC86EAC32FDFD' }
)

function Test-Prepared {
  foreach ($t in $targets) {
    if (-not (Test-Path $t.Path)) { return $false }
    $item = Get-Item $t.Path
    if ($item.Length -ne $t.Length) { return $false }
    if ((Get-FileHash $t.Path -Algorithm SHA256).Hash.ToUpperInvariant() -ne $t.Sha) { return $false }
  }
  return $true
}

if (-not $Force -and (Test-Prepared)) {
  Write-Host "[voice] Assets already prepared: $voiceDir"
  exit 0
}

$curl = Get-Command 'curl.exe' -ErrorAction SilentlyContinue
if (-not $curl) { throw 'curl.exe not found. Windows 10 1803+ / Windows 11 is required.' }
$tar = Get-Command 'tar.exe' -ErrorAction SilentlyContinue
if (-not $tar) { throw 'tar.exe not found. Windows 10 1803+ / Windows 11 is required.' }

function Get-VerifiedArchive {
  param([string]$Url, [string]$Sha, [string]$Dest)
  $needDownload = $true
  if (Test-Path $Dest) {
    $existing = (Get-FileHash $Dest -Algorithm SHA256).Hash.ToUpperInvariant()
    if ($existing -eq $Sha) { $needDownload = $false }
  }
  if ($needDownload) {
    Write-Host "[voice] Downloading $Url"
    & $curl.Source -L --fail --http1.1 --retry 3 --retry-delay 3 --connect-timeout 20 --max-time 300 -sS -o $Dest $Url
    if ($LASTEXITCODE -ne 0) { throw "Download failed ($LASTEXITCODE): $Url" }
  }
  $actual = (Get-FileHash $Dest -Algorithm SHA256).Hash.ToUpperInvariant()
  if ($actual -ne $Sha) {
    Remove-Item $Dest -Force -ErrorAction SilentlyContinue
    throw "SHA-256 mismatch for $Dest (expected $Sha, got $actual)"
  }
}

# Use the briefing-dl-voice- prefix so the runtime cleanup for briefing-voice-* never touches these files.
$tempDir = Join-Path $env:TEMP ('briefing-dl-voice-assets-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tempDir | Out-Null
$runtimeArchive = Join-Path $env:TEMP 'briefing-dl-voice-runtime-v1.13.5.tar.bz2'
$modelArchive = Join-Path $env:TEMP 'briefing-dl-voice-model-zipformer-ctc-small-zh-int8-2025-07-16.tar.bz2'
try {
  Get-VerifiedArchive -Url $runtimeUrl -Sha $runtimeSha -Dest $runtimeArchive
  Get-VerifiedArchive -Url $modelUrl -Sha $modelSha -Dest $modelArchive

  Write-Host '[voice] Extracting runtime and model ...'
  $rtDir = Join-Path $tempDir 'runtime'
  $mdDir = Join-Path $tempDir 'model'
  New-Item -ItemType Directory -Force -Path $rtDir, $mdDir | Out-Null
  & $tar.Source -xjf $runtimeArchive -C $rtDir
  if ($LASTEXITCODE -ne 0) { throw 'Failed to extract runtime archive.' }
  & $tar.Source -xjf $modelArchive -C $mdDir
  if ($LASTEXITCODE -ne 0) { throw 'Failed to extract model archive.' }

  New-Item -ItemType Directory -Force -Path $binDir, $modelDir | Out-Null
  $rtRoot = Join-Path $rtDir 'sherpa-onnx-v1.13.5-win-x64-shared-MT-Release'
  $mdRoot = Join-Path $mdDir 'sherpa-onnx-zipformer-ctc-small-zh-int8-2025-07-16'
  Copy-Item (Join-Path $rtRoot 'bin\sherpa-onnx-offline.exe') (Join-Path $binDir 'sherpa-onnx-offline.exe') -Force
  Copy-Item (Join-Path $rtRoot 'bin\onnxruntime.dll') (Join-Path $binDir 'onnxruntime.dll') -Force
  Copy-Item (Join-Path $rtRoot 'bin\onnxruntime_providers_shared.dll') (Join-Path $binDir 'onnxruntime_providers_shared.dll') -Force
  Copy-Item (Join-Path $mdRoot 'model.int8.onnx') (Join-Path $modelDir 'model.int8.onnx') -Force
  Copy-Item (Join-Path $mdRoot 'tokens.txt') (Join-Path $modelDir 'tokens.txt') -Force
} finally {
  Remove-Item $tempDir -Recurse -Force -ErrorAction SilentlyContinue
}

foreach ($t in $targets) {
  if (-not (Test-Path $t.Path)) { throw "Voice asset missing after prepare: $($t.Path)" }
  $actual = (Get-FileHash $t.Path -Algorithm SHA256).Hash.ToUpperInvariant()
  if ($actual -ne $t.Sha) { throw "Voice asset checksum mismatch: $($t.Path)" }
}
$total = (Get-ChildItem $voiceDir -Recurse -File | Measure-Object Length -Sum).Sum
Write-Host ("[voice] Prepared {0} files ({1:N1} MB) in {2}" -f $targets.Count, ($total / 1MB), $voiceDir)
exit 0
