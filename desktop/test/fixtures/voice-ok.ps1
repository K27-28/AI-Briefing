# Test fixture for voice-input smoke tests: behaves like sapi-recognize.ps1
# but never touches audio hardware or System.Speech. ASCII-only.
param()
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Start-Sleep -Milliseconds 450
[Console]::Out.Write('{"ok":true,"text":"\u8bed\u97f3\u5f55\u5165\u6d4b\u8bd5\u5f85\u529e","confidence":0.9}')
[Console]::Out.Flush()
