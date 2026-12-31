# Test fixture for voice-input smoke tests: behaves like recognize.ps1
# but never touches audio hardware or the local speech engine. ASCII-only.
param(
  [string]$EngineDir = '',
  [string]$TempWavPath = '',
  [string]$FinishFlagPath = ''
)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::Out.WriteLine('{"event":"ready"}')
[Console]::Out.Flush()
if ($FinishFlagPath) {
  # Wait for the UI's cooperative "finish" signal (or time out like the real max-recording cap).
  $deadline = [DateTime]::UtcNow.AddMilliseconds(3500)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (Test-Path -LiteralPath $FinishFlagPath) { break }
    Start-Sleep -Milliseconds 50
  }
} else {
  Start-Sleep -Milliseconds 900
}
Start-Sleep -Milliseconds 100
[Console]::Out.Write('{"ok":true,"text":"\u8bed\u97f3\u5f55\u5165\u6d4b\u8bd5\u5f85\u529e","confidence":0.9}')
[Console]::Out.Flush()
