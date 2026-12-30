# Local offline voice input for the todo field.
#
# Uses the Windows built-in System.Speech (SAPI) Chinese dictation recognizer.
# Audio is captured and recognized by the operating system in memory; this script
# never writes audio files and never uses the network. It prints exactly one
# compact JSON object to stdout:
#   { "ok": true, "text": "...", "confidence": 0.42 }
#   { "ok": false, "code": "NO_ZH_RECOGNIZER" | "NO_AUDIO_DEVICE" | "NO_SPEECH" | "ENGINE_ERROR" }
#
# NOTE: ASCII-only on purpose. Windows PowerShell 5.1 reads BOM-less scripts as
# ANSI, so non-ASCII literals here would be garbled on non-UTF-8 code pages.
param(
  [int]$InitialSilenceTimeoutMs = 6000,
  [int]$BabbleTimeoutMs = 6000,
  [int]$EndSilenceTimeoutMs = 800
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $OutputEncoding = [Console]::OutputEncoding
} catch {
  # stdout encoding setup is best effort; the main process decodes UTF-8
}

function Write-Result {
  param([hashtable]$Payload)
  $json = $Payload | ConvertTo-Json -Compress
  [Console]::Out.Write($json)
  [Console]::Out.Flush()
}

function Invoke-Recognition {
  Add-Type -AssemblyName System.Speech

  $installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
  $recognizer = $null
  foreach ($item in $installed) {
    if ($null -ne $item -and $null -ne $item.Culture -and $item.Culture.Name -eq 'zh-CN') {
      $recognizer = $item
      break
    }
  }
  if ($null -eq $recognizer) {
    foreach ($item in $installed) {
      if ($null -ne $item -and $null -ne $item.Culture -and $item.Culture.Name -like 'zh-*') {
        $recognizer = $item
        break
      }
    }
  }
  if ($null -eq $recognizer) {
    return @{ ok = $false; code = 'NO_ZH_RECOGNIZER' }
  }

  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($recognizer)
  try {
    $engine.InitialSilenceTimeout = [TimeSpan]::FromMilliseconds($InitialSilenceTimeoutMs)
    $engine.BabbleTimeout = [TimeSpan]::FromMilliseconds($BabbleTimeoutMs)
    $engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds($EndSilenceTimeoutMs)
    $engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds($EndSilenceTimeoutMs)
    [void]$engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
    try {
      $engine.SetInputToDefaultAudioDevice()
    } catch {
      return @{ ok = $false; code = 'NO_AUDIO_DEVICE' }
    }

    $result = $engine.Recognize()
    if ($null -eq $result) {
      return @{ ok = $false; code = 'NO_SPEECH' }
    }
    return @{
      ok = $true
      text = [string]$result.Text
      confidence = [math]::Round([double]$result.Confidence, 3)
    }
  } finally {
    try { $engine.Dispose() } catch { }
  }
}

try {
  $outcome = Invoke-Recognition
  if ($null -eq $outcome -or -not ($outcome -is [hashtable])) {
    $outcome = @{ ok = $false; code = 'ENGINE_ERROR' }
  }
  Write-Result -Payload $outcome
} catch {
  Write-Result -Payload @{ ok = $false; code = 'ENGINE_ERROR' }
}
