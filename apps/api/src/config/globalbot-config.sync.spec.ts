import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import * as amqp from 'amqplib';
import { ConversationService } from '../voicebot/conversation.service';
import { ActiveCallsService } from '../voicebot/active-calls.service';
import { VoicebotQueueConsumer } from '../voicebot/voicebot-queue.consumer';
import { configQueueName, parseConfig, GlobalbotConfigSync } from './globalbot-config.sync';
import { fakeConfig } from './testing';

jest.mock('amqplib', () => ({ connect: jest.fn() }));
// El backoff de arranque reintenta a 1 s y 2 s.
jest.setTimeout(15000);

const SECRET_VALUE = 'sk-super-secreta';
const until = async (check: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('no pasó a tiempo');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/**
 * pci falso: sirve GET /integrations/globalvoice/config con la versión y settings que diga el
 * test, exige el token y puede estar "caído" (503).
 */
class FakePci {
  version = 1;
  settings: Record<string, string> = {};
  down = false;
  requests: IncomingMessage[] = [];
  private server?: Server;

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      this.requests.push(req);
      const [path, query] = (req.url ?? '').split('?');
      if (path !== '/integrations/globalvoice/config') return void res.writeHead(404).end();
      // Una instancia de globalvoice es de una empresa: el tenantId es obligatorio (contrato v2 §2.2).
      if (new URLSearchParams(query).get('tenantId') !== 'tenant-1') return void res.writeHead(400).end();
      if (req.headers.authorization !== 'Bearer token-de-servicio') return void res.writeHead(401).end();
      if (this.down) return void res.writeHead(503).end(`detalle con ${SECRET_VALUE}`);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ v: 2, version: this.version, updatedAt: new Date().toISOString(), settings: this.settings, extensions: [] }));
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

/** Broker falso: una conexión por connect(), con canales que registran lo que se les pide. */
function fakeBroker() {
  const connections: { url: string; closed: boolean; handlers: Record<string, (arg?: unknown) => void> }[] = [];
  const channels: Record<string, jest.Mock | unknown>[] = [];
  let consumers: { queue: string; cb: (msg: amqp.ConsumeMessage | null) => void; channel: (typeof channels)[number] }[] = [];
  (amqp.connect as jest.Mock).mockImplementation(async (url: string) => {
    const conn = { url, closed: false, handlers: {} as Record<string, (arg?: unknown) => void> };
    connections.push(conn);
    return {
      on: (event: string, handler: (arg?: unknown) => void) => (conn.handlers[event] = handler),
      close: jest.fn(async () => {
        conn.closed = true;
      }),
      createChannel: async () => {
        const channel: Record<string, unknown> = {
          on: jest.fn(),
          assertExchange: jest.fn(async () => undefined),
          assertQueue: jest.fn(async () => undefined),
          deleteQueue: jest.fn(async () => undefined),
          bindQueue: jest.fn(async () => undefined),
          prefetch: jest.fn(async () => undefined),
          ack: jest.fn(),
          nack: jest.fn(),
          close: jest.fn(async () => undefined),
        };
        channel.consume = jest.fn(async (queue: string, cb: (msg: amqp.ConsumeMessage | null) => void) => {
          consumers.push({ queue, cb, channel });
        });
        channels.push(channel);
        return channel;
      },
    };
  });
  return {
    connections,
    channels,
    reset: () => {
      connections.length = 0;
      channels.length = 0;
      consumers = [];
    },
    /** Publica en la cola de config.changed de este proceso. */
    configChanged(data: unknown) {
      const consumer = [...consumers].reverse().find((c) => c.queue === configQueueName());
      if (!consumer) throw new Error('nadie escucha config.changed');
      const msg = { content: Buffer.from(JSON.stringify({ pattern: 'config.changed', data })), fields: {} } as amqp.ConsumeMessage;
      consumer.cb(msg);
      return { msg, channel: consumer.channel };
    },
  };
}

describe('parseConfig', () => {
  it('valida la forma y normaliza los internos', () => {
    const parsed = parseConfig({
      v: 1,
      version: 3,
      settings: { A: 'x' },
      extensions: [{ id: 'e1', number: '201', name: 'Mesa', tenantId: 't1', flowId: null, enabled: true }],
    });
    expect(parsed).toEqual({ version: 3, settings: { A: 'x' }, extensions: [{ id: 'e1', number: '201', name: 'Mesa', tenantId: 't1', flowId: null, enabled: true }] });
  });

  it('C60: voiceLiterals opcional, sin repetidos ni vacíos y con el texto exacto', () => {
    const parsed = parseConfig({ v: 1, version: 3, settings: {}, voiceLiterals: ['Hola. ', 'Hola. ', '', '  ', 7, 'Menú: 1. Soporte'] });
    expect(parsed.voiceLiterals).toEqual(['Hola. ', 'Menú: 1. Soporte']);
    expect(parseConfig({ v: 1, version: 3, settings: {} })).not.toHaveProperty('voiceLiterals');
  });

  it('rechaza un v mayor, settings que no son string y respuestas sin version', () => {
    expect(() => parseConfig({ v: 3, version: 1, settings: {} })).toThrow('v=3');
    expect(() => parseConfig({ v: 2, version: 1, settings: { A: 1 } })).toThrow('settings.A');
    expect(() => parseConfig({ v: 2, settings: {} })).toThrow('version');
  });

  it('los errores nombran claves, nunca valores', () => {
    expect(() => parseConfig({ v: 1, version: 1, settings: { MINIMAX_API_KEY: { valor: SECRET_VALUE } } })).toThrow(/^settings\.MINIMAX_API_KEY no es string$/);
  });
});

describe('GlobalbotConfigSync contra un pci falso', () => {
  const pci = new FakePci();
  const broker = fakeBroker();
  let url: string;
  let logged: string[];
  const syncs: GlobalbotConfigSync[] = [];
  const consumers: VoicebotQueueConsumer[] = [];

  const base = {
    LIVEKIT_URL: 'ws://lk',
    LIVEKIT_API_KEY: 'devkey',
    LIVEKIT_API_SECRET: 'devsecret',
    MINIMAX_API_KEY: SECRET_VALUE,
    MINIMAX_TTS_VOICE_ID: 'voz',
    STT_EXCHANGE: 'stt.transcripts',
  };

  beforeAll(async () => {
    url = await pci.start();
  });
  afterAll(() => pci.stop());

  beforeEach(() => {
    broker.reset();
    pci.version = 1;
    pci.down = false;
    pci.requests = [];
    pci.settings = { ...base, GLOBALVOICE_ENABLED: 'true', RABBITMQ_URL: 'amqp://stt-broker-1' };
    logged = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      });
    }
  });

  afterEach(async () => {
    for (const s of syncs.splice(0)) await s.onModuleDestroy();
    for (const c of consumers.splice(0)) await c.onModuleDestroy();
    jest.restoreAllMocks();
  });

  /** Voicebot armado con la config de pci y el consumer de transcripciones (una clave `reconecta`). */
  function voicebot(env: Record<string, string> = {}) {
    const config = fakeConfig({ GLOBALBOT_URL: url, GLOBALBOT_TENANT_ID: 'tenant-1', GLOBALBOT_SERVICE_TOKEN: 'token-de-servicio', GLOBALBOT_RABBITMQ_URL: 'amqp://pci-broker', ...env });
    const sync = new GlobalbotConfigSync(config);
    const consumer = new VoicebotQueueConsumer(
      config,
      { enqueue: jest.fn(), speechSignal: jest.fn() } as unknown as ConversationService,
      new ActiveCallsService(),
    );
    syncs.push(sync);
    consumers.push(consumer);
    consumer.onModuleInit();
    sync.onModuleInit();
    return { config, sync, consumer };
  }

  const sttConnections = () => broker.connections.filter((c) => c.url.startsWith('amqp://stt-broker'));

  it('arranque: pide la config con el token y el tenantId, la aplica y recién ahí consume', async () => {
    const { config } = voicebot();
    expect(sttConnections()).toHaveLength(0); // antes de la config, nada

    await until(() => config.ready);
    expect(pci.requests[0].headers.authorization).toBe('Bearer token-de-servicio');
    expect(pci.requests[0].url).toContain('tenantId=tenant-1');
    expect(config.version).toBe(1);
    await until(() => sttConnections().length === 1);
    expect(sttConnections()[0].url).toBe('amqp://stt-broker-1');
  });

  it('sin GLOBALBOT_TENANT_ID no pide nada: una instancia es de una empresa', async () => {
    const { config, sync } = voicebot({ GLOBALBOT_TENANT_ID: '' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pci.requests).toHaveLength(0);
    expect(config.ready).toBe(false);
    expect(logged.some((line) => line.includes('GLOBALBOT_TENANT_ID'))).toBe(true);
  });

  it('pci caído al arrancar: no atiende y reintenta hasta que vuelve', async () => {
    pci.down = true;
    const { config } = voicebot();
    await until(() => pci.requests.length >= 2);
    expect(config.ready).toBe(false);
    expect(config.get('GLOBALVOICE_ENABLED')).toBe('false');
    expect(sttConnections()).toHaveLength(0);

    pci.down = false;
    await until(() => config.ready, 5000);
    await until(() => sttConnections().length === 1);
  });

  it('escucha config.changed en una cola propia, no durable y auto_delete', async () => {
    const { config } = voicebot();
    await until(() => config.ready);
    await until(() => broker.channels.some((ch) => (ch.bindQueue as jest.Mock).mock.calls.some(([q]) => q === configQueueName())));

    const channel = broker.channels.find((ch) => (ch.bindQueue as jest.Mock).mock.calls.some(([q]) => q === configQueueName()))!;
    expect(channel.assertExchange).toHaveBeenCalledWith('voicebot.events', 'topic', { durable: true });
    expect(channel.assertQueue).toHaveBeenCalledWith(configQueueName(), { exclusive: true, durable: false, autoDelete: true });
    expect(channel.bindQueue).toHaveBeenCalledWith(configQueueName(), 'voicebot.events', 'config.changed');
  });

  it('cambio en caliente: config.changed con versión nueva → relee y aplica sin reconectar', async () => {
    const { config } = voicebot();
    await until(() => config.ready);
    await until(() => sttConnections().length === 1);
    await until(() => broker.connections.some((c) => c.url === 'amqp://pci-broker'));

    pci.version = 2;
    pci.settings = { ...pci.settings, MINIMAX_TTS_SPEED: '1.3' };
    await until(() => {
      try {
        broker.configChanged({ v: 1, version: 2, sections: ['tts'], restart: { stt: false } });
        return true;
      } catch {
        return false;
      }
    });
    await until(() => config.version === 2);
    expect(config.get('MINIMAX_TTS_SPEED')).toBe('1.3');
    expect(sttConnections()).toHaveLength(1); // TTS es caliente: el consumer no se tocó
  });

  it('cambio que reconecta: otra RABBITMQ_URL cierra la conexión vieja y abre la nueva', async () => {
    const { config, sync } = voicebot();
    await until(() => sttConnections().length === 1);

    pci.version = 2;
    pci.settings = { ...pci.settings, RABBITMQ_URL: 'amqp://stt-broker-2' };
    await sync.pull();
    await until(() => sttConnections().length === 2);
    expect(config.version).toBe(2);
    expect(sttConnections()[0].closed).toBe(true);
    expect(sttConnections()[1].url).toBe('amqp://stt-broker-2');
  });

  it('apagar el voicebot desde pci deja de consumir pero sigue escuchando la config', async () => {
    const { config, sync } = voicebot();
    await until(() => sttConnections().length === 1);

    pci.version = 2;
    pci.settings = { ...pci.settings, GLOBALVOICE_ENABLED: 'false' };
    await sync.pull();
    await until(() => sttConnections()[0].closed);
    expect(config.get('GLOBALVOICE_ENABLED')).toBe('false');
    expect(broker.connections.find((c) => c.url === 'amqp://pci-broker')?.closed).toBe(false);
  });

  it('ignora un config.changed viejo y rechaza uno de una versión mayor del contrato', async () => {
    const { config } = voicebot();
    await until(() => config.ready);
    await until(() => broker.connections.some((c) => c.url === 'amqp://pci-broker'));
    const before = pci.requests.length;

    const old = broker.configChanged({ v: 1, version: 1 });
    expect(old.channel.ack).toHaveBeenCalledWith(old.msg);
    const future = broker.configChanged({ v: 3, version: 9 });
    expect(future.channel.nack).toHaveBeenCalledWith(future.msg, false, false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pci.requests.length).toBe(before);
  });

  it('al reconectar a GLOBALBOT_RABBITMQ_URL vuelve a pedir la config (pudo perderse un aviso)', async () => {
    const { config } = voicebot();
    await until(() => config.ready);
    await until(() => broker.connections.some((c) => c.url === 'amqp://pci-broker'));
    const before = pci.requests.length;

    pci.version = 2;
    pci.settings = { ...pci.settings, MINIMAX_TTS_SPEED: '1.1' };
    broker.connections.find((c) => c.url === 'amqp://pci-broker')!.handlers.close();
    // Reconecta a los 5 s y ahí relee.
    await until(() => broker.connections.filter((c) => c.url === 'amqp://pci-broker').length === 2, 8000);
    await until(() => config.version === 2);
    expect(pci.requests.length).toBe(before + 1);
    expect(config.get('MINIMAX_TTS_SPEED')).toBe('1.1');
  });

  it('nunca loguea valores ni el cuerpo de la respuesta', async () => {
    pci.down = true;
    const { config, sync } = voicebot();
    await until(() => pci.requests.length >= 1);
    pci.down = false;
    await until(() => config.ready, 5000);
    pci.version = 2;
    pci.settings = { ...pci.settings, MINIMAX_API_KEY: 'sk-otra-secreta' };
    await sync.pull();

    expect(logged.some((line) => line.includes('MINIMAX_API_KEY'))).toBe(true); // el nombre sí
    for (const line of logged) {
      expect(line).not.toContain(SECRET_VALUE);
      expect(line).not.toContain('sk-otra-secreta');
      expect(line).not.toContain('devsecret');
      expect(line).not.toContain('stt-broker');
    }
  });

  it('sin GLOBALBOT_RABBITMQ_URL funciona igual, solo con el pull periódico', async () => {
    const config = fakeConfig({ GLOBALBOT_URL: url, GLOBALBOT_TENANT_ID: 'tenant-1', GLOBALBOT_SERVICE_TOKEN: 'token-de-servicio' });
    const sync = new GlobalbotConfigSync(config);
    syncs.push(sync);
    sync.onModuleInit();
    await until(() => config.ready);
    expect(broker.connections).toHaveLength(0);
  });

  it('sin GLOBALBOT_URL no pide nada (modo local)', async () => {
    const config = fakeConfig({ GLOBALVOICE_ENABLED: 'false' });
    const sync = new GlobalbotConfigSync(config);
    syncs.push(sync);
    sync.onModuleInit();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pci.requests).toHaveLength(0);
    expect(config.ready).toBe(true);
  });
});
