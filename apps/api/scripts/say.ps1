<#
.SYNOPSIS
  Reproduce un audio en un room de LiveKit, sin discar.

.EXAMPLE
  .\scripts\say.ps1                                  # el audio por defecto, en el room por defecto
  .\scripts\say.ps1 -Room demo -WaitForDigit
  .\scripts\say.ps1 -AudioUrl "https://.../prompt.mp3?Expires=1&Signature=abc%3D" -Room demo
#>
[CmdletBinding()]
param(
  [string]$AudioUrl,
  [string]$AudioPath,
  [string]$Room,
  [switch]$WaitForDigit,
  [int]$DigitTimeoutMs,
  [string[]]$Digits,
  [string]$CallbackUrl,
  [string]$ApiUrl = 'http://localhost:3002'
)

$body = @{}
if ($AudioUrl)       { $body.audioUrl = $AudioUrl }
if ($AudioPath)      { $body.audioPath = $AudioPath }
if ($Room)           { $body.room = $Room }
if ($WaitForDigit)   { $body.waitForDigit = $true }
if ($DigitTimeoutMs) { $body.digitTimeoutMs = $DigitTimeoutMs }
if ($Digits)         { $body.digits = $Digits }
if ($CallbackUrl)    { $body.callbackUrl = $CallbackUrl }

Invoke-RestMethod -Method Post -Uri "$ApiUrl/calls/say" -ContentType 'application/json' `
  -Body ($body | ConvertTo-Json -Compress)
