import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import * as amqp from 'amqplib';
import { isSpeechSignalEvent, isTranscriptEvent } from './transcript-event';
import { ConversationService, VoiceRoute } from './conversation.service';
import { ActiveCallsService } from './active-calls.service';

const RECONNECT_DELAY_MS = 5000;
/** Cada cuánto se repite el aviso de mensajes de rooms que no son llamadas activas. */
const UNKNOWN_WARN_MS = 30000;
/** Claves `reconecta` del consumer (contrato §3.4). */
const RESTART_KEYS = [
  'GLOBALVOICE_ENABLED',
  'GLOBALVOICE_SOURCE',
  'RABBITMQ_URL',
  'STT_EXCHANGE',
  'GLOBALVOICE_QUEUE',
  'GLOBALVOICE_ROUTING_KEY',
  'GLOBALVOICE_QUEUE_TTL_MS',
  'GLOBALVOICE_PREFETCH',
];

/** La declaración chocó con una cola que ya existe con otras propiedades (406). */
function isPreconditionFailed(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown };
  return e?.code === 406 || String(e?.message ?? '').includes('PRECONDITION_FAILED');
}

/**
 * Entrada del voicebot por RabbitMQ (GLOBALVOICE_SOURCE=amqp, el default).
 *
 * El evento no trae room: va en la routing key. El worker del stt publica
 * `transcript.<callKey>` (contrato §4) y acá se bindea `transcript.#`. Solo se atienden las
 * llamadas activas (ActiveCallsService); `transcript.segment` (el default del STT) es de la
 * página `/` (AmqpConsumerService) y se ignora.
 *
 * - Ack recién cuando el turno que incluye el mensaje terminó: si la API se cae a mitad
 *   de una respuesta, RabbitMQ lo vuelve a entregar.
 * - La cola tiene x-message-ttl (GLOBALVOICE_QUEUE_TTL_MS): en una charla de voz una frase
 *   vieja no sirve, así que lo que espera de más se descarta. Si la cola ya existe con otro
 *   TTL, RabbitMQ rechaza la declaración (PRECONDITION_FAILED): se borra y se recrea, total
 *   lo que tenía adentro eran frases viejas.
 * - El prefetch deja varios mensajes en vuelo a la vez: es lo que permite juntar los
 *   fragmentos pendientes de un room en un solo turno y atender varios rooms en paralelo.
 * - Cambiar en caliente cualquiera de RESTART_KEYS (desde pci) cierra la conexión y la
 *   vuelve a abrir con la config nueva; lo no confirmado lo reentrega RabbitMQ.
 */
@Injectable()
export class VoicebotQueueConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VoicebotQueueConsumer.name);
  private connection?: amqp.ChannelModel;
  private channel?: amqp.Channel;
  /** Sube en cada arranque y parada: una conexión de una generación vieja no reconecta. */
  private generation = 0;
  private unknownWarnedAt = 0;
  private unwatch?: () => void;

  constructor(
    private readonly config: VoicebotConfig,
    private readonly conversation: ConversationService,
    private readonly calls: ActiveCallsService,
  ) {}

  onModuleInit(): void {
    this.unwatch = this.config.watch(RESTART_KEYS, () => this.restart());
  }

  async onModuleDestroy(): Promise<void> {
    this.unwatch?.();
    await this.stop();
  }

  /** Para /health: null si no se usa (voicebot apagado o entrada http); si no, si está consumiendo. */
  get connected(): boolean | null {
    return this.enabled ? Boolean(this.channel) : null;
  }

  private get enabled(): boolean {
    const on = ['true', '1', 'yes', 'on'].includes(this.config.get<string>('GLOBALVOICE_ENABLED', 'false').trim().toLowerCase());
    return on && this.config.get<string>('GLOBALVOICE_SOURCE', 'amqp').trim().toLowerCase() === 'amqp';
  }

  private async restart(): Promise<void> {
    const wasRunning = Boolean(this.connection);
    await this.stop();
    if (!this.enabled) {
      if (wasRunning) this.logger.log('Voicebot apagado o con entrada http: dejo de consumir la cola');
      return;
    }
    void this.connectLoop(this.generation);
  }

  private async stop(): Promise<void> {
    this.generation += 1;
    const [channel, connection] = [this.channel, this.connection];
    this.channel = this.connection = undefined;
    await channel?.close().catch(() => undefined);
    await connection?.close().catch(() => undefined);
  }

  private async connectLoop(generation: number): Promise<void> {
    while (generation === this.generation) {
      try {
        await this.consume(generation);
        return;
      } catch (err) {
        if (generation !== this.generation) return;
        this.logger.error(`Conexión AMQP falló: ${(err as Error).message}. Reintento en ${RECONNECT_DELAY_MS} ms`);
        // Primero se suelta: así su 'close' no dispara otra reconexión en paralelo.
        const failed = this.connection;
        this.connection = this.channel = undefined;
        await failed?.close().catch(() => undefined);
        // unref: la espera no mantiene vivo el proceso (lo mantiene el servidor HTTP); en los tests no lo traba.
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS).unref());
      }
    }
  }

  private async consume(generation: number): Promise<void> {
    const url = this.config.getOrThrow<string>('RABBITMQ_URL');
    const exchange = this.config.getOrThrow<string>('STT_EXCHANGE');
    const queue = this.config.get<string>('GLOBALVOICE_QUEUE', 'globalvoice.turns');
    const binding = this.config.get<string>('GLOBALVOICE_ROUTING_KEY', 'transcript.#');

    const connection = await amqp.connect(url);
    if (generation !== this.generation) {
      await connection.close().catch(() => undefined);
      return;
    }
    this.connection = connection;
    connection.on('close', () => {
      if (generation !== this.generation || this.connection !== connection) return;
      this.logger.warn('Conexión AMQP cerrada, reconectando…');
      this.connection = this.channel = undefined;
      void this.connectLoop(generation);
    });
    connection.on('error', (err: Error) => this.logger.error(`Error AMQP: ${err.message}`));

    let channel = await this.openChannel(connection);
    await channel.assertExchange(exchange, 'topic', { durable: true });
    const ttl = Number(this.config.get<string>('GLOBALVOICE_QUEUE_TTL_MS', '30000'));
    const declare = (ch: amqp.Channel) => ch.assertQueue(queue, { durable: true, arguments: { 'x-message-ttl': ttl } });
    try {
      await declare(channel);
    } catch (error) {
      if (!isPreconditionFailed(error)) throw error;
      // El canal quedó cerrado por el error: se abre otro para borrar y recrear.
      this.logger.warn(`La cola ${queue} existe con otro x-message-ttl: la borro y la creo con ${ttl} ms`);
      channel = await this.openChannel(connection);
      await channel.deleteQueue(queue);
      await declare(channel);
    }
    this.channel = channel;
    await channel.bindQueue(queue, exchange, binding);
    await channel.prefetch(Number(this.config.get<string>('GLOBALVOICE_PREFETCH', '50')));

    await channel.consume(queue, (msg) => {
      if (msg) this.onMessage(channel, msg, binding);
    });

    this.logger.log(`Voicebot consumiendo ${exchange}/${binding} → cola ${queue}`);
  }

  private async openChannel(connection: amqp.ChannelModel): Promise<amqp.Channel> {
    const channel = await connection.createChannel();
    // Sin listener, un error del canal (p. ej. PRECONDITION_FAILED) tiraría el proceso.
    channel.on('error', (err: Error) => this.logger.warn(`Error en el canal AMQP: ${err.message}`));
    return channel;
  }

  private onMessage(channel: amqp.Channel, msg: amqp.ConsumeMessage, binding: string): void {
    // El canal puede haberse caído mientras se respondía: RabbitMQ ya lo va a reentregar.
    const ack = () => {
      try {
        channel.ack(msg);
      } catch {
        /* canal cerrado */
      }
    };

    let event: unknown;
    try {
      event = JSON.parse(msg.content.toString('utf-8'));
    } catch {
      event = undefined;
    }
    if (isSpeechSignalEvent(event)) {
      ack();
      // Una señal reentregada (la API se cayó) ya es vieja: "está hablando" no se sostiene.
      const route = this.routeOf(msg.fields.routingKey, binding);
      if (!route || msg.fields.redelivered) return;
      this.conversation.speechSignal(route, event.type);
      return;
    }
    if (!isTranscriptEvent(event)) {
      this.logger.warn(`Mensaje descartado, no es un TranscriptEvent: ${msg.content.toString('utf-8').slice(0, 200)}`);
      ack();
      return;
    }

    const route = this.routeOf(msg.fields.routingKey, binding);
    if (!route) {
      ack();
      return;
    }
    if (!this.conversation.enqueue(route, event, ack)) ack();
  }

  /**
   * La llamada de `transcript.<callKey>`, o undefined si no es una llamada activa: una llamada que
   * ya cortó, un room ajeno o un STT mal configurado. Eso se descarta (y se avisa cada
   * UNKNOWN_WARN_MS): una llamada nunca recibe lo que se dijo en otra.
   */
  private routeOf(routingKey: string, binding: string): VoiceRoute | undefined {
    const key = roomFromRoutingKey(routingKey, binding);
    if (!key) return undefined;
    const route = this.calls.route(key);
    if (!route && Date.now() - this.unknownWarnedAt >= UNKNOWN_WARN_MS) {
      this.unknownWarnedAt = Date.now();
      this.logger.warn(`Descartado: '${routingKey}' no es de ninguna llamada activa`);
    }
    return route;
  }
}

/**
 * `transcript.listenRoom` con binding `transcript.#` → `listenRoom`.
 * `transcript.segment` (default del STT) o sin sufijo → undefined: no es para el voicebot.
 */
export function roomFromRoutingKey(routingKey: string, binding: string): string | undefined {
  const prefix = binding.replace(/[#*]$/, '');
  if (!prefix || !routingKey.startsWith(prefix)) return undefined;
  const room = routingKey.slice(prefix.length);
  return room && room !== 'segment' ? room : undefined;
}
