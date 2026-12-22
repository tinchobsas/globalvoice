import { fakeConfig } from '../config/testing';
import * as amqp from 'amqplib';
import { ConversationService } from './conversation.service';
import { ActiveCallsService } from './active-calls.service';
import { roomFromRoutingKey, VoicebotQueueConsumer } from './voicebot-queue.consumer';

jest.mock('amqplib', () => ({ connect: jest.fn() }));

describe('roomFromRoutingKey', () => {
  it('saca el room de escucha de la routing key', () => {
    expect(roomFromRoutingKey('transcript.listenRoom', 'transcript.#')).toBe('listenRoom');
    expect(roomFromRoutingKey('transcript.sala.1', 'transcript.#')).toBe('sala.1');
  });

  it('el default del STT (transcript.segment) no es para el voicebot', () => {
    expect(roomFromRoutingKey('transcript.segment', 'transcript.#')).toBeUndefined();
    expect(roomFromRoutingKey('transcript.segment', 'transcript.segment')).toBeUndefined();
  });
});

describe('VoicebotQueueConsumer', () => {
  const env: Record<string, string> = {
    GLOBALVOICE_ENABLED: 'true',
    RABBITMQ_URL: 'amqp://localhost',
    STT_EXCHANGE: 'stt.transcripts',
  };
  const config = fakeConfig(env);

  let onMessage: (msg: amqp.ConsumeMessage) => void;
  const channel = {
    assertExchange: jest.fn(),
    assertQueue: jest.fn(),
    deleteQueue: jest.fn(),
    bindQueue: jest.fn(),
    prefetch: jest.fn(),
    consume: jest.fn(async (_q: string, cb: typeof onMessage) => {
      onMessage = cb;
    }),
    ack: jest.fn(),
    on: jest.fn(),
    close: jest.fn(async () => undefined),
  };
  const enqueue = jest.fn();
  const speechSignal = jest.fn();
  /** Una llamada activa: `transcript.int-201_abc` → escucha `int-201_abc-escucha`, habla `int-201_abc`. */
  const calls = new ActiveCallsService();
  const route = { listen: 'int-201_abc-escucha', speak: 'int-201_abc' };
  calls.add({ kind: 'sip', key: 'int-201_abc', callId: 'int-201_abc', route });

  const message = (routingKey: string, body: unknown) =>
    ({ fields: { routingKey }, content: Buffer.from(JSON.stringify(body)) }) as unknown as amqp.ConsumeMessage;
  const transcript = { text: 'hola', start: 0, end: 1, language: 'es', timestamp: '2026-10-02T13:00:00+00:00' };

  async function start() {
    (amqp.connect as jest.Mock).mockResolvedValue({ on: jest.fn(), createChannel: async () => channel, close: jest.fn(async () => undefined) });
    const consumer = new VoicebotQueueConsumer(
      config,
      { enqueue, speechSignal } as unknown as ConversationService,
      calls,
    );
    consumer.onModuleInit();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    return consumer;
  }

  beforeEach(() => jest.clearAllMocks());

  it('declara la cola con TTL y prefetch', async () => {
    await start();
    expect(channel.assertQueue).toHaveBeenCalledWith('globalvoice.turns', { durable: true, arguments: { 'x-message-ttl': 30000 } });
    expect(channel.bindQueue).toHaveBeenCalledWith('globalvoice.turns', 'stt.transcripts', 'transcript.#');
    expect(channel.prefetch).toHaveBeenCalledWith(50);
  });

  it('encola en la llamada de la routing key (callKey) y hace ack recién al terminar el turno', async () => {
    await start();
    enqueue.mockReturnValue(true);
    const msg = message('transcript.int-201_abc', transcript);

    onMessage(msg);

    expect(enqueue).toHaveBeenCalledWith(route, transcript, expect.any(Function));
    expect(channel.ack).not.toHaveBeenCalled();
    enqueue.mock.calls[0][2]();
    expect(channel.ack).toHaveBeenCalledWith(msg);
  });

  it('hace ack enseguida de lo descartado y de lo malformado', async () => {
    await start();
    enqueue.mockReturnValue(false);

    onMessage(message('transcript.int-201_abc', transcript));
    onMessage(message('transcript.int-201_abc', { foo: 1 }));

    expect(channel.ack).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('pasa las señales del VAD a la conversación, con ack enseguida', async () => {
    await start();
    const msg = message('transcript.int-201_abc', { type: 'speech_started', timestamp: '2026-10-02T13:00:00+00:00' });

    onMessage(msg);

    expect(speechSignal).toHaveBeenCalledWith(route, 'speech_started');
    expect(enqueue).not.toHaveBeenCalled();
    expect(channel.ack).toHaveBeenCalledWith(msg);
  });

  it('descarta una señal reentregada: ya es vieja', async () => {
    await start();
    const msg = message('transcript.int-201_abc', { type: 'speech_started', timestamp: '2026-10-02T13:00:00+00:00' });
    (msg.fields as { redelivered?: boolean }).redelivered = true;

    onMessage(msg);

    expect(speechSignal).not.toHaveBeenCalled();
    expect(channel.ack).toHaveBeenCalledWith(msg);
  });

  it('acepta las transcripciones con type: transcript', async () => {
    await start();
    enqueue.mockReturnValue(true);

    onMessage(message('transcript.int-201_abc', { type: 'transcript', ...transcript }));

    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('descarta transcripciones y señales de rooms que no son llamadas activas', async () => {
    await start();
    const msg = message('transcript.int-999_zzz', transcript);
    const signal = message('transcript.int-201_abc-otro', { type: 'speech_started', timestamp: '2026-10-02T13:00:00+00:00' });

    onMessage(msg);
    onMessage(signal);

    expect(enqueue).not.toHaveBeenCalled();
    expect(speechSignal).not.toHaveBeenCalled();
    expect(channel.ack).toHaveBeenCalledWith(msg);
    expect(channel.ack).toHaveBeenCalledWith(signal);
  });

  it('ignora transcript.segment (la página / sin bot)', async () => {
    await start();
    const msg = message('transcript.segment', transcript);

    onMessage(msg);

    expect(enqueue).not.toHaveBeenCalled();
    expect(channel.ack).toHaveBeenCalledWith(msg);
  });

  it('no se conecta con GLOBALVOICE_SOURCE=http', async () => {
    env.GLOBALVOICE_SOURCE = 'http';
    try {
      await start();
      expect(amqp.connect).not.toHaveBeenCalled();
    } finally {
      delete env.GLOBALVOICE_SOURCE;
    }
  });

  it('si la cola existe con otro TTL (PRECONDITION_FAILED), la borra y la recrea', async () => {
    channel.assertQueue.mockRejectedValueOnce(Object.assign(new Error('PRECONDITION_FAILED - inequivalent arg x-message-ttl'), { code: 406 }));
    await start();
    expect(channel.deleteQueue).toHaveBeenCalledWith('globalvoice.turns');
    expect(channel.assertQueue).toHaveBeenCalledTimes(2);
    expect(channel.assertQueue).toHaveBeenLastCalledWith('globalvoice.turns', { durable: true, arguments: { 'x-message-ttl': 30000 } });
    expect(channel.consume).toHaveBeenCalled();
  });

  it('otro error al declarar la cola no la borra', async () => {
    channel.assertQueue.mockRejectedValueOnce(new Error('ACCESS_REFUSED'));
    const consumer = await start();
    expect(channel.deleteQueue).not.toHaveBeenCalled();
    await consumer.onModuleDestroy(); // corta el reintento
  });
});
