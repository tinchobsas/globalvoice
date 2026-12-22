<#
.SYNOPSIS
  Levanta a mano el servidor HTTP de Piper (TTS local, C66) en este mismo host. Desde C68 no hace
  falta: el voicebot lo levanta y lo baja solo según GLOBALVOICE_TTS_PROVIDER. Uno levantado con este
  script, el voicebot lo usa pero no lo baja.

.DESCRIPTION
  La primera vez crea un venv en apps/api/.piper, instala piper-tts y baja las voces del catálogo
  oficial (rhasspy/piper-voices en Hugging Face). Después solo lo levanta. Cada voz bajada se puede
  elegir con PIPER_VOICE sin reiniciar: el servidor la carga la primera vez que se la pide.
  Voces: es_AR-daniela-high (femenina, Argentina, ~114 MB, la de por defecto) y es_MX-ald-medium
  (masculina, México, ~63 MB; su ficha recomienda PIPER_NOISE_SCALE 0.5 y PIPER_NOISE_W_SCALE 0.333).
  El voicebot lo usa con GLOBALVOICE_TTS_PROVIDER=piper y PIPER_URL=http://127.0.0.1:<Port>.
  Escucha solo en 127.0.0.1: no tiene autenticación y no tiene que salir del host.

.EXAMPLE
  .\scripts\piper-server.ps1
  .\scripts\piper-server.ps1 -Voices es_AR-daniela-high,es_MX-claude-high -Port 5001
#>
[CmdletBinding()]
param(
  # La primera es la que usa el servidor si el pedido no trae voz.
  [string[]]$Voices = @('es_AR-daniela-high', 'es_MX-ald-medium'),
  [int]$Port = 5000
)
$ErrorActionPreference = 'Stop'

$root = Join-Path $PSScriptRoot '..\.piper'
$venv = Join-Path $root 'venv'
$voiceDir = Join-Path $root 'voices'
$python = Join-Path $venv 'Scripts\python.exe'

if (-not (Test-Path $python)) {
  Write-Host "Creando el venv de Piper en $venv"
  New-Item -ItemType Directory -Force $root | Out-Null
  python -m venv $venv
  & $python -m pip install --quiet piper-tts flask
}

New-Item -ItemType Directory -Force $voiceDir | Out-Null
foreach ($voice in $Voices) {
  if (-not (Test-Path (Join-Path $voiceDir "$voice.onnx"))) {
    Write-Host "Bajando la voz $voice"
    & $python -m piper.download_voices --download-dir $voiceDir $voice
  }
}

Write-Host "Piper en http://127.0.0.1:$Port (voces: $($Voices -join ', '))"
& $python -m piper.http_server --host 127.0.0.1 --port $Port --data-dir $voiceDir -m $Voices[0]
