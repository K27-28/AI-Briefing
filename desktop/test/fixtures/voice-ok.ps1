# Test fixture for voice-input smoke tests: behaves like recognize.ps1
# but never touches audio hardware or the local speech engine. ASCII-only.
param(
  [string]$EngineDir = '',
  [string]$TempWavPath = ''
)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::Out.WriteLine('{"event":"ready"}')
[Console]::Out.Flush()
Start-Sleep -Milliseconds 900
[Console]::Out.Write('{"ok":true,"text":"\u8bed\u97f3\u5f55\u5165\u6d4b\u8bd5\u5f85\u529e","confidence":0.9}')
[Console]::Out.Flush()
