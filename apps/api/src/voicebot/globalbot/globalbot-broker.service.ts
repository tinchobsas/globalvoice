import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import * as amqp from 'amqplib';
import { CONTRACT_VERSION } from '../../config/globalbot-config.sync';
import { VoicebotConfig } from '../../config/voicebot-config';

/** Colas de pci (contrato §5.2 y §5.3): durables, las consume pci. */
export const VOICE_EVENTS_QUEUE = 'globalvoice.events';
export const VOICE_TURN_QUEUE = 'globalvoice.turn';
/** Comandos de pci al voicebot (contrato §6): durable, la consume el voicebot. */
export const COMMANDS_QUEUE = 'globalvoice.commands';
const RECONNECT_DELAY_MS = 5000;

/** Envoltorio de todo mensaje entre pci y el voicebot (§5.1): correlationId y replyTo van en el cuerpo. */
export interface BrokerMessage<T = Record<string, unknown>> {
  pattern: string;
  data: T & { v: number };
  correlationId?: string;
  replyTo?: string;
  timestamp: string;
}

export type ReplyHandler = (message: BrokerMessage) => void;
/** Atiende un comando de `globalvoice.commands`. El mensaje se confirma cuando termina. */
export type CommandHandler = (message: BrokerMessage) => Promise<void>;

/**
 * Conexión del voicebot a GLOBALBOT_RABBITMQ_URL para el canal de voz (contrato §5): publica en
 * `globalvoice.events` y `globalvoice.turn`, y recibe las respuestas en su cola propia
 * `globalvoice.rpc.reply.<instanceId>` (exclusive: se borra al cerrar la conexión, C35).
 *
 * Reglas de broker de pci (§1.1): ack/nack blindados, nunca colas anónimas ni `amq.*`. Se
 * reconecta sola. Sin broker, `publish` devuelve false y el que llama decide (un turno lo toma
 * como falla; `call.ended` se loguea y se pierde: no se reintenta).
 *
 * Solo con GLOBALBOT_URL: en modo local no se conecta a nada.
 */
@Injectable()
export class GlobalbotBrokerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GlobalbotBrokerService.name);
  /** Al azar por proceso: dos voicebots (o un reinicio) nunca comparten la cola de respuestas. */
  readonly replyQueue = `globalvoice.rpc.reply.${hostname()}-${randomUUID().slice(0, 8)}`;
  private connection?: amqp.ChannelModel;
  private channel?: amqp.Channel;
  private handler?: ReplyHandler;
  private commandHandler?: CommandHandler;
  private stopping = false;
  private connecting?: Promise<void>;

  constructor(private readonly config: VoicebotConfig) {}

  onModuleInit(): void {
    if (!this.config.globalbotMode) return;
    if (!this.config.localValue('GLOBALBOT_RABBITMQ_URL')) {
      this.logger.error('Con GLOBALBOT_URL hace falta GLOBALBOT_RABBITMQ_URL: sin eso no hay turnos con pci y las llamadas se cortan');
      return;
    }
    void this.connectLoop();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    await this.connection?.close().catch(() => undefined);
  }

  get connected(): boolean {
    return Boolean(this.channel);
  }

  /** Quien recibe las respuestas de `globalvoice.turn` (VoiceTurnClient). */
  onReply(handler: ReplyHandler): void {
    this.handler = handler;
  }

  /** Quien atiende los comandos de `globalvoice.commands` (CommandsService). */
  onCommand(handler: CommandHandler): void {
    this.commandHandler = handler;
  }

  /**
   * Responde un comando que vino con `replyTo` (RPC, contrato §6): mismo envoltorio que
   * `globalvoice.turn`, con el `correlationId` del pedido. Sin `replyTo` no se responde.
   */
  reply(request: BrokerMessage, data: Record<string, unknown>): boolean {
    if (!request.replyTo) return false;
    return this.publish(request.replyTo, {
      pattern: `${request.pattern}.reply`,
      correlationId: request.correlationId,
      timestamp: new Date().toISOString(),
      data: { v: CONTRACT_VERSION, ...data },
    });
  }

  /** Publica en una cola de pci. false si no hay conexión (o el canal no aceptó el mensaje). */
  publish(queue: string, message: BrokerMessage): boolean {
    const channel = this.channel;
    if (!channel) return false;
    try {
      channel.sendToQueue(queue, Buffer.from(JSON.stringify(message)), { contentType: 'application/json', persistent: true });
      return true;
    } catch (error) {
      this.logger.warn(`No se pudo publicar ${message.pattern} en ${queue}: ${(error as Error).message}`);
      return false;
    }
  }

  private async connectLoop(): Promise<void> {
    while (!this.stopping) {
      try {
        await this.connect();
        return;
      } catch (error) {
        this.logger.warn(`Sin conexión a GLOBALBOT_RABBITMQ_URL para los turnos: ${(error as Error).message}. Reintento en ${RECONNECT_DELAY_MS} ms`);
        await sleep(RECONNECT_DELAY_MS);
      }
    }
  }

  private async connect(): Promise<void> {
    const connection = await amqp.connect(this.config.localValue('GLOBALBOT_RABBITMQ_URL')!);
    this.connection = connection;
    connection.on('error', (error: Error) => this.logger.warn(`Error AMQP (turnos con pci): ${error.message}`));
    connection.on('close', () => {
      if (this.connection !== connection) return;
      this.channel = undefined;
      if (this.stopping) return;
      this.logger.warn('Se cortó la conexión de turnos a GLOBALBOT_RABBITMQ_URL, reconectando…');
      void sleep(RECONNECT_DELAY_MS).then(() => this.connectLoop());
    });

    const channel = await connection.createChannel();
    channel.on('error', (error: Error) => this.logger.warn(`Error en el canal de turnos: ${error.message}`));
    await channel.assertQueue(VOICE_EVENTS_QUEUE, { durable: true });
    await channel.assertQueue(VOICE_TURN_QUEUE, { durable: true });
    await channel.assertQueue(this.replyQueue, { exclusive: true, durable: false, autoDelete: true });
    await channel.consume(this.replyQueue, (msg) => {
      if (msg) this.onMessage(channel, msg);
    });
    this.channel = channel;

    // Los comandos en un canal propio, de a uno: un comando lento no frena las respuestas de turnos.
    const commands = await connection.createChannel();
    commands.on('error', (error: Error) => this.logger.warn(`Error en el canal de comandos: ${error.message}`));
    await commands.prefetch(1);
    await commands.assertQueue(COMMANDS_QUEUE, { durable: true });
    await commands.consume(COMMANDS_QUEUE, (msg) => {
      if (msg) void this.onCommandMessage(commands, msg);
    });
    this.logger.log(`Turnos con pci: publica en ${VOICE_TURN_QUEUE}/${VOICE_EVENTS_QUEUE}, respuestas en ${this.replyQueue}; comandos de ${COMMANDS_QUEUE}`);
  }

  private async onCommandMessage(channel: amqp.Channel, msg: amqp.ConsumeMessage): Promise<void> {
    const message = parseMessage(msg);
    if (!message) {
      this.logger.warn('Comando de pci descartado: no es un BrokerMessage');
      settle(() => channel.nack(msg, false, false));
      return;
    }
    if (typeof message.data.v === 'number' && message.data.v > CONTRACT_VERSION) {
      this.logger.error(`${message.pattern} con v=${message.data.v}, este voicebot entiende hasta v=${CONTRACT_VERSION}: descartado`);
      settle(() => channel.nack(msg, false, false));
      return;
    }
    try {
      if (this.commandHandler) await this.commandHandler(message);
      else this.logger.warn(`Comando ${message.pattern} sin quien lo atienda: descartado`);
    } catch (error) {
      // Un comando que falla no se reintenta en loop: se loguea y se confirma.
      this.logger.error(`No se pudo atender el comando ${message.pattern}: ${(error as Error).message}`);
    }
    settle(() => channel.ack(msg));
  }

  private onMessage(channel: amqp.Channel, msg: amqp.ConsumeMessage): void {
    const message = parseMessage(msg);
    if (!message) {
      this.logger.warn('Respuesta de pci descartada: no es un BrokerMessage');
      settle(() => channel.nack(msg, false, false));
      return;
    }
    if (typeof message.data.v === 'number' && message.data.v > CONTRACT_VERSION) {
      this.logger.error(`${message.pattern} con v=${message.data.v}, este voicebot entiende hasta v=${CONTRACT_VERSION}: descartado`);
      settle(() => channel.nack(msg, false, false));
      return;
    }
    settle(() => channel.ack(msg));
    try {
      this.handler?.(message);
    } catch (error) {
      this.logger.error(`No se pudo procesar ${message.pattern}: ${(error as Error).message}`);
    }
  }
}

/** El cuerpo como BrokerMessage, o undefined si no lo es. */
function parseMessage(msg: amqp.ConsumeMessage): BrokerMessage | undefined {
  try {
    const message = JSON.parse(msg.content.toString('utf-8')) as BrokerMessage;
    return typeof message?.data === 'object' && message.data !== null ? message : undefined;
  } catch {
    return undefined;
  }
}

/** ack/nack blindados: el canal puede haberse cerrado (contrato §1.1). */
function settle(fn: () => void): void {
  try {
    fn();
  } catch {
    /* canal cerrado */
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());
