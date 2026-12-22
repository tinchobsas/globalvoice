<#
.SYNOPSIS
  Corta la llamada en curso sacando al participante SIP del room.

.EXAMPLE
  .\scripts\hangup.ps1                          # corta todas las llamadas del room por defecto
  .\scripts\hangup.ps1 -Room demo -Identity sip-1789224963203
#>
[CmdletBinding()]
param(
  [string]$Room,
  [string]$Identity,
  [string]$ApiUrl = 'http://localhost:3002'
)

$body = @{}
if ($Room)     { $body.room = $Room }
if ($Identity) { $body.identity = $Identity }

Invoke-RestMethod -Method Post -Uri "$ApiUrl/calls/hangup" -ContentType 'application/json' `
  -Body ($body | ConvertTo-Json -Compress)
