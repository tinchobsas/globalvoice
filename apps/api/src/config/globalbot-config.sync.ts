import { hostname } from 'node:os';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import * as amqp from 'amqplib';
import { Extension, GlobalbotConfig, VoicebotConfig } from './voicebot-config';

/** Mayor del contrato que entiende este globalvoice (contrato v2 de GlobalBot). */
export const CONTRACT_VERSION = 2;
/** Red de seguridad por si se perdió un config.changed (contrato §3.1). */
const POLL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
const RECONNECT_DELAY_MS = 5000;
const EVENTS_EXCHANGE = 'voicebot.events';
const CONFIG_CHANGED = 'config.changed';

/**
 * Trae la config de GlobalBot y la mantiene al día (contrato v2, §2.2 y §2.4):
 *
 * - `GET {GLOBALBOT_URL}/integrations/globalvoice/config?tenantId={GLOBALBOT_TENANT_ID}` con
 *   `Authorization: Bearer GLOBALBOT_SERVICE_TOKEN` al arrancar (reintenta con backoff hasta
 *   tenerla), al (re)conectar a GLOBALBOT_RABBITMQ_URL, al recibir `config.changed` con una
 *   versión nueva, y cada 5 minutos. **Una instancia = una empresa**: el `tenantId` es obligatorio.
 * - `config.changed` llega por el exchange `voicebot.events` (nombre que se mantiene porque también
 *   lo escucha el stt) a una cola propia de este proceso, no durable y auto_delete: dos procesos
 *   nunca comparten cola, y un evento perdido con globalvoice caído no importa porque al arrancar
 *   relee todo.
 *
 * Nunca loguea el cuerpo de la respuesta ni valores: trae secrets en claro.
 * Sin GLOBALBOT_URL no hace nada: globalvoice corre con su `.env` (modo local).
 */
@Injectable()
export class GlobalbotConfigSync implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GlobalbotConfigSync.name);
  private stopping = false;
  private pollTimer?: NodeJS.Timeout;
  private connection?: amqp.ChannelModel;
  /** Un pull a la vez: los pedidos que llegan mientras tanto se juntan en uno más. */
  private pulling: Promise<boolean> | null = null;
  private pullAgain = false;

  constructor(private readonly config: VoicebotConfig) {}

  onModuleInit(): void {
    if (!this.config.globalbotMode) {
      this.logger.log('Sin GLOBALBOT_URL: la configuración sale del .env (modo local)');
      return;
    }
    void this.firstPull();
    if (this.config.localValue('GLOBALBOT_RABBITMQ_URL')) void this.listenLoop();
    else this.logger.warn('Sin GLOBALBOT_RABBITMQ_URL: no llegan los avisos de cambio, la config se relee cada 5 minutos');
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    clearInterval(this.pollTimer);
    await this.connection?.close().catch(() => undefined);
  }

  /** Pide la config a pci y la aplica. false si no se pudo (queda la que había). */
  pull(): Promise<boolean> {
    if (this.pulling) {
      this.pullAgain = true;
      return this.pulling;
    }
    this.pulling = (async () => {
      let ok = false;
      do {
        this.pullAgain = false;
        ok = await this.pullOnce();
      } while (this.pullAgain && !this.stopping);
      return ok;
    })().finally(() => {
      this.pulling = null;
    });
    return this.pulling;
  }

  private async firstPull(): Promise<void> {
    let delay = RETRY_MIN_MS;
    while (!this.stopping && !this.config.ready) {
      if (await this.pull()) break;
      this.logger.warn(`Sin config de pci: no atiendo llamadas. Reintento en ${delay} ms`);
      await sleep(delay);
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    }
    if (this.stopping) return;
    this.pollTimer = setInterval(() => void this.pull(), POLL_MS);
    this.pollTimer.unref?.();
  }

  private async pullOnce(): Promise<boolean> {
    const tenantId = this.config.localValue('GLOBALBOT_TENANT_ID')?.trim();
    if (!tenantId) {
      // Una instancia de globalvoice es de UNA empresa (G17): sin empresa no hay config que pedir.
      this.logger.error('Falta GLOBALBOT_TENANT_ID: no sé de qué empresa pedir la config');
      return false;
    }
    const url = `${this.config.localValue('GLOBALBOT_URL')!.replace(/\/+$/, '')}/integrations/globalvoice/config?tenantId=${encodeURIComponent(tenantId)}`;
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { authorization: `Bearer ${this.config.localValue('GLOBALBOT_SERVICE_TOKEN') ?? ''}`, accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.warn(`No se pudo pedir la config a pci: ${(error as Error).message}`);
      return false;
    }
    if (!response.ok) {
      // Ni el cuerpo: podría traer algo sensible.
      await response.body?.cancel().catch(() => undefined);
      this.logger.warn(`pci respondió HTTP ${response.status} al pedir la config`);
      return false;
    }

    let config: GlobalbotConfig;
    try {
      config = parseConfig(await response.json());
    } catch (error) {
      this.logger.error(`Config de pci inválida: ${(error as Error).message}`);
      return false;
    }
    this.config.apply(config);
    return true;
  }

  private async listenLoop(): Promise<void> {
    while (!this.stopping) {
      try {
        await this.listen();
        return;
      } catch (error) {
        this.logger.warn(`No se pudo escuchar ${CONFIG_CHANGED} en GLOBALBOT_RABBITMQ_URL: ${(error as Error).message}. Reintento en ${RECONNECT_DELAY_MS} ms`);
        await sleep(RECONNECT_DELAY_MS);
      }
    }
  }

  private async listen(): Promise<void> {
    const connection = await amqp.connect(this.config.localValue('GLOBALBOT_RABBITMQ_URL')!);
    this.connection = connection;
    connection.on('error', (error: Error) => this.logger.warn(`Error AMQP (pci): ${error.message}`));
    connection.on('close', () => {
      if (this.stopping || this.connection !== connection) return;
      this.logger.warn('Se cortó la conexión a GLOBALBOT_RABBITMQ_URL, reconectando…');
      void sleep(RECONNECT_DELAY_MS).then(() => this.listenLoop());
    });

    const channel = await connection.createChannel();
    channel.on('error', (error: Error) => this.logger.warn(`Error en el canal de ${CONFIG_CHANGED}: ${error.message}`));
    const queue = configQueueName();
    await channel.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
    // Exclusiva de esta conexión (C72): RabbitMQ 4.x ya no admite colas no durables y no exclusivas
    // (`transient_nonexcl_queues`). Se borra sola al cortarse la conexión y se redeclara al reconectar.
    await channel.assertQueue(queue, { exclusive: true, durable: false, autoDelete: true });
    await channel.bindQueue(queue, EVENTS_EXCHANGE, CONFIG_CHANGED);
    await channel.consume(queue, (msg) => {
      if (msg) this.onMessage(channel, msg);
    });
    this.logger.log(`Escuchando ${EVENTS_EXCHANGE}/${CONFIG_CHANGED} en la cola ${queue}`);

    // Pudo haber cambios mientras no estaba escuchando.
    if (this.config.ready) void this.pull();
  }

  private onMessage(channel: amqp.Channel, msg: amqp.ConsumeMessage): void {
    let data: { v?: unknown; version?: unknown } | undefined;
    try {
      data = (JSON.parse(msg.content.toString('utf-8')) as { data?: typeof data }).data;
    } catch {
      data = undefined;
    }
    if (!data || typeof data.version !== 'number') {
      this.logger.warn(`${CONFIG_CHANGED} descartado: no trae data.version`);
      settle(() => channel.nack(msg, false, false));
      return;
    }
    if (typeof data.v === 'number' && data.v > CONTRACT_VERSION) {
      this.logger.error(`${CONFIG_CHANGED} con v=${data.v}, este voicebot entiende hasta v=${CONTRACT_VERSION}: descartado`);
      settle(() => channel.nack(msg, false, false));
      return;
    }
    settle(() => channel.ack(msg));
    const current = this.config.version;
    if (current === null || data.version > current) void this.pull();
  }
}

/** Cola de config.changed de este proceso. */
export function configQueueName(): string {
  return `globalvoice.config.${hostname()}-${process.pid}`;
}

/** Valida la forma de la respuesta de pci (contrato §3.1). Los mensajes no incluyen valores. */
export function parseConfig(body: unknown): GlobalbotConfig {
  if (!isObject(body)) throw new Error('no es un objeto');
  if (typeof body.v !== 'number') throw new Error('falta v');
  if (body.v > CONTRACT_VERSION) throw new Error(`v=${body.v}, este voicebot entiende hasta v=${CONTRACT_VERSION}`);
  if (typeof body.version !== 'number' || !Number.isFinite(body.version)) throw new Error('falta version');
  if (!isObject(body.settings)) throw new Error('falta settings');

  const settings: Record<string, string> = {};
  for (const [key, value] of Object.entries(body.settings)) {
    if (typeof value !== 'string') throw new Error(`settings.${key} no es string`);
    settings[key] = value;
  }

  const extensions: Extension[] = [];
  const list = body.extensions ?? [];
  if (!Array.isArray(list)) throw new Error('extensions no es una lista');
  for (const [i, item] of list.entries()) {
    if (!isObject(item) || typeof item.id !== 'string' || typeof item.number !== 'string') {
      throw new Error(`extensions[${i}] sin id o number`);
    }
    extensions.push({
      id: item.id,
      number: item.number,
      name: typeof item.name === 'string' ? item.name : '',
      tenantId: typeof item.tenantId === 'string' ? item.tenantId : '',
      flowId: typeof item.flowId === 'string' ? item.flowId : null,
      enabled: item.enabled !== false,
    });
  }
  // C60: opcional. Lo que no es un texto se ignora (no invalida la config: son solo para pregrabar).
  // Sin trim: el audio se busca por el texto exacto del `say literal`.
  const literals = Array.isArray(body.voiceLiterals)
    ? [...new Set(body.voiceLiterals.filter((text): text is string => typeof text === 'string' && text.trim() !== ''))]
    : undefined;
  return { version: body.version, settings, extensions, ...(literals ? { voiceLiterals: literals } : {}) };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** ack/nack blindados: el canal puede haberse cerrado (contrato §1.1). */
function settle(fn: () => void): void {
  try {
    fn();
  } catch {
    /* canal cerrado: RabbitMQ lo reentrega */
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());
