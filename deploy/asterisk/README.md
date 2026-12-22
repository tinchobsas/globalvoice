# Puente Asterisk: Anura ⇄ LiveKit SIP

**Dónde corre:** como servicio `asterisk` del stack `livekit` de Portainer en el host de LiveKit SIP
(red del host, SIP 5070, RTP 20100–20299). La imagen `voicebot-asterisk:latest` se construye en ese
host desde esta carpeta (`docker build -t voicebot-asterisk:latest .`) y las credenciales de Anura
son variables del stack (`ANURA_*`), no del compose. Tras cambiar un archivo de acá: copiarlo, volver
a construir la imagen y recrear el servicio desde Portainer.

Asterisk se registra en Anura con la cuenta gateway (usuario y clave, como un teléfono) y pasa las
llamadas a LiveKit SIP; las salientes del bot hacen el camino inverso, con el header
`X-Anura-Realm`. Ni LiveKit ni el voicebot cambian.

| Archivo | Qué es |
|---|---|
| `pjsip.conf.template` | Registro y endpoint de Anura (TCP), endpoint de LiveKit (UDP) |
| `extensions.conf.template` | Anura → LiveKit (`LIVEKIT_TARGET` o el número que llegó) y LiveKit → Anura |
| `rtp.conf.template`, `modules.conf` | Rango de audio (default 20100–20299, fuera del de livekit/sip); sin `chan_sip` ni el resolvedor unbound |
| `Dockerfile`, `docker-compose.yml`, `docker-entrypoint.sh` | **Despliegue**: contenedor con red del host, en el host de LiveKit SIP |
| `.env.example` | Variables del contenedor (el `.env` real no se commitea) |
| `render.py` | Genera la config desde un archivo de variables sin imprimir valores |
| `install-wsl.sh` | Instala Asterisk si falta, genera la config y (re)arranca |

Variables: `ANURA_USERNAME`, `ANURA_PASSWORD`, `ANURA_DOMAIN`, `ANURA_PROXY` (`host:puerto`), o
`Usuario`/`Password`/`Domain`/`Outbound proxy` tal como las entrega Anura; `LIVEKIT_SIP_HOST`
(`ip:puerto`), `ASTERISK_SIP_PORT` (5070), `ASTERISK_RTP_START`/`_END` (20100–20299) y `LIVEKIT_TARGET` (interno habilitado en pci).
**Las credenciales nunca van en el repo**: el archivo generado queda en `/etc/asterisk`, 0640.

```bash
# Despliegue (host de LiveKit SIP): completar .env a partir de .env.example y
docker compose up -d --build
docker compose exec asterisk asterisk -rx 'pjsip show registrations'   # anura: Registered

# Sin Docker (solo pruebas), como root
LIVEKIT_TARGET=201 bash deploy/asterisk/install-wsl.sh <archivo con las credenciales> <ip:puerto de LiveKit SIP>
asterisk -rx 'pjsip show registrations'   # anura: Registered
```

En el voicebot (desde pci): la IP de Asterisk en `SIP_INBOUND_ALLOWED_ADDRESSES` y `LIVEKIT_TARGET`
entre los internos habilitados.
