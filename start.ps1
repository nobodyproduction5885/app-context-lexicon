$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$Url = "http://127.0.0.1:4173"
Start-Job -ScriptBlock {
  param($Path)
  Set-Location $Path
  npm run dev
} -ArgumentList $PSScriptRoot | Out-Null
Start-Sleep -Seconds 2
Start-Process $Url
Write-Host "Context Lexicon is running at $Url"
Write-Host "Close this PowerShell window or stop the background job to end the server."
Receive-Job -Wait -AutoRemoveJob *
