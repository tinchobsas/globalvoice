#!/usr/bin/env bash
# Instala o actualiza el puente en un Ubuntu (WSL o servidor) y (re)arranca Asterisk. Como root.
# Uso: install-wsl.sh <archivo .env con las credenciales> [LIVEKIT_SIP_HOST]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
command -v asterisk >/dev/null || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq asterisk; }
[ -n "${2:-}" ] && export LIVEKIT_SIP_HOST="$2"
python3 "$here/render.py" "$1" /etc/asterisk
chown asterisk:asterisk /etc/asterisk/{pjsip,extensions,rtp,modules}.conf
if asterisk -rx 'core show version' >/dev/null 2>&1; then
  asterisk -rx 'core restart now' >/dev/null
else
  mkdir -p /var/run/asterisk && chown asterisk:asterisk /var/run/asterisk
  asterisk -U asterisk -G asterisk
fi
echo "Asterisk arrancado"
