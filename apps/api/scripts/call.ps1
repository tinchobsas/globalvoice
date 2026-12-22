<#
.SYNOPSIS
  Dispara una llamada contra la API del voicebot sin pelearse con las comillas.

.EXAMPLE
  .\scripts\call.ps1 -To 1000
  .\scripts\call.ps1 -To 1000 -AudioUrl "https://.../prompt.mp3?Expires=1&Signature=abc%3D" -DigitTimeoutMs 20000
  .\scripts\call.ps1 -To 1000 -CallbackUrl "http://localhost:5678/webhook/voicebot" -Async
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$To,
  [string]$AudioUrl,
  [string]$AudioPath,
  [int]$DigitTimeoutMs,
  [string[]]$Digits,
  [string]$Room,
  [string]$CallbackUrl,
  [switch]$Async,
  [string]$ApiUrl = 'http://localhost:3002'
)

$body = @{ to = $To }
if ($AudioUrl)       { $body.audioUrl = $AudioUrl }
if ($AudioPath)      { $body.audioPath = $AudioPath }
if ($DigitTimeoutMs) { $body.digitTimeoutMs = $DigitTimeoutMs }
if ($Digits)         { $body.digits = $Digits }
if ($Room)           { $body.room = $Room }
if ($CallbackUrl)    { $body.callbackUrl = $CallbackUrl }
if ($Async)          { $body.async = $true }

# ConvertTo-Json escapa la URL firmada por nosotros: nada de comillas a mano.
Invoke-RestMethod -Method Post -Uri "$ApiUrl/calls" -ContentType 'application/json' `
  -Body ($body | ConvertTo-Json -Compress)
