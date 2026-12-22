#!/usr/bin/env bash
set -euo pipefail
# Las variables llegan por env_file; render.py las toma del entorno (el archivo vacío es a propósito).
: > /tmp/vacio.env
python3 /opt/puente/render.py /tmp/vacio.env /etc/asterisk
chown asterisk:asterisk /etc/asterisk/{pjsip,extensions,rtp,modules}.conf
# Silencio por RTP cuando el canal no tiene nada que mandar (Wait de las llamadas de prueba): sin audio,
# livekit/sip corta a los ~12 s por media-timeout.
grep -q '^transmit_silence' /etc/asterisk/asterisk.conf || sed -i '/^\[options\]/a transmit_silence = yes' /etc/asterisk/asterisk.conf
exec asterisk -f -U asterisk -G asterisk
