# globalvoice

Complemento de voz de **GlobalBot / BTS Assist**: atiende llamadas telefónicas (SIP por LiveKit), con
el worker `stt` como servicio aparte para la transcripción, un LLM de voz en streaming y TTS.

**GlobalBot ejecuta los flujos; globalvoice verbaliza.** Cada turno de la llamada viaja a GlobalBot
por RabbitMQ RPC y globalvoice dice las acciones que recibe (`say`, `hangup`, `transfer`).

## Estado de este repo

Snapshot del voicebot original (rama `feat/integracion-voicebot` de `tinchobsas/voicebot`) tomado el
2026-12-21, **sin el historial** y sin la infraestructura ni la documentación de pci.

Lo que **todavía habla de pci** y hay que adaptar (hito H10.1 del plan de GlobalBot):

- `apps/api/src/voicebot/pci/` y `apps/api/src/config/globalbot-config.sync.ts` — el adaptador HTTP + broker
  contra pci (`GLOBALBOT_URL`, `GLOBALBOT_SERVICE_TOKEN`, `GLOBALBOT_RABBITMQ_URL`, colas `globalvoice.turn` / `globalvoice.events` /
  `globalvoice.commands`).
- `apps/api/.env.example` — el bloque `PCI_*` y los comentarios que mencionan pci.
- Nombres de paquete (`@voicebot/api`) y de claves `GLOBALVOICE_*`.

## Contrato

La interfaz vigente es el **contrato v2 de globalvoice**, que vive en el repo de GlobalBot:
`docs/voicebot/contrato.md`. Lo que el `stt` consume (`GET /integrations/stt/config` y el exchange
`voicebot.events`) sigue con la forma de v1.37 porque el stt es un servicio y no se modifica.

## Estructura

- `apps/api` — NestJS: llamadas entrantes y salientes, canal de voz, LiveKit, SIP, LLM de voz, TTS,
  comandos y sink HTTP del stt.
- `deploy/asterisk` — Asterisk como interfaz de salida (trunk entrante y saliente).
- `deploy/voicebot` — Dockerfile base de la API.

## Comandos

Desde la raíz:

- `npm run dev -w apps/api` — API en watch (puerto 3002).
- `npm test -w apps/api` — tests (Jest).
- `npm run build -w apps/api` — build.
