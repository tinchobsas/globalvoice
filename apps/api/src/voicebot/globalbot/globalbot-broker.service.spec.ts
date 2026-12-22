import { EventEmitter } from 'node:events';
import * as amqp from 'amqplib';
import { fakeConfig } from '../../config/testing';
import { GlobalbotBrokerService } from './globalbot-broker.service';

jest.mock('amqplib', () => ({ connect: jest.fn() }));

/** Canal falso: anota declaraciones y publicaciones, y deja entregar mensajes a mano. */
function fakeChannel() {
  const channel = Object.assign(new EventEmitter(), {
    assertQueue: jest.fn(async (_queue: string, _options?: unknown) => ({})),
    prefetch: jest.fn(async (_count: number) => undefined),
    sendToQueue: jest.fn((_queue: string, _content: Buffer, _options?: unknown) => true),
    ack: jest.fn(),
    nack: jest.fn(),
    consumer: undefined as undefined | ((msg: unknown) => void),
    consume: jest.fn(async (_queue: string, fn: (msg: unknown) => void) => {
      channel.consumer = fn;
      return { consumerTag: 'c' };
    }),
  });
  return channel;
}

const until = async (condition: () => boolean) => {
  for (const end = Date.now() + 2000; !condition() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 5));
};

describe('GlobalbotBrokerService (contrato §1.1, §5)', () => {
  let channel: ReturnType<typeof fakeChannel>;
  /** El canal propio de globalvoice.commands (el segundo que se crea). */
  let commands: ReturnType<typeof fakeChannel>;

  beforeEach(() => {
    channel = fakeChannel();
    commands = fakeChannel();
    const channels = [channel, commands];
    const connection = Object.assign(new EventEmitter(), { createChannel: async () => channels.shift()!, close: jest.fn(async () => undefined) });
    (amqp.connect as jest.Mock).mockReset().mockResolvedValue(connection);
  });

  const start = async () => {
    const broker = new GlobalbotBrokerService(fakeConfig({ GLOBALBOT_URL: 'http://pci', GLOBALBOT_RABBITMQ_URL: 'amqp://pci-broker' }));
    broker.onModuleInit();
    await until(() => broker.connected);
    return broker;
  };
  const deliver = (body: unknown) => {
    const msg = { content: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) };
    channel.consumer!(msg);
    return msg;
  };

  it('declara globalvoice.events y globalvoice.turn durables y su cola de respuesta exclusive con nombre propio', async () => {
    const broker = await start();
    expect(amqp.connect).toHaveBeenCalledWith('amqp://pci-broker');
    expect(channel.assertQueue).toHaveBeenCalledWith('globalvoice.events', { durable: true });
    expect(channel.assertQueue).toHaveBeenCalledWith('globalvoice.turn', { durable: true });
    expect(broker.replyQueue).toMatch(/^globalvoice\.rpc\.reply\./);
    expect(channel.assertQueue).toHaveBeenCalledWith(broker.replyQueue, { exclusive: true, durable: false, autoDelete: true });
  });

  it('publica JSON persistente; sin conexión devuelve false', async () => {
    const offline = new GlobalbotBrokerService(fakeConfig({ GLOBALBOT_URL: 'http://pci' }));
    expect(offline.publish('globalvoice.turn', { pattern: 'globalvoice.turn', timestamp: '', data: { v: 1 } })).toBe(false);

    const broker = await start();
    expect(broker.publish('globalvoice.events', { pattern: 'call.started', timestamp: 't', data: { v: 1, callId: 'x' } })).toBe(true);
    const [queue, content, options] = channel.sendToQueue.mock.calls[0];
    expect(queue).toBe('globalvoice.events');
    expect(JSON.parse(content.toString())).toMatchObject({ pattern: 'call.started', data: { v: 1, callId: 'x' } });
    expect(options).toMatchObject({ contentType: 'application/json', persistent: true });
  });

  it('entrega las respuestas con ack; rechaza sin requeue un v mayor o algo que no es un BrokerMessage (§7)', async () => {
    const broker = await start();
    const handler = jest.fn();
    broker.onReply(handler);

    const good = deliver({ pattern: 'globalvoice.turn.reply', correlationId: 'c-1', data: { v: 1, turnId: 't' } });
    expect(channel.ack).toHaveBeenCalledWith(good);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ correlationId: 'c-1' }));

    const future = deliver({ pattern: 'globalvoice.turn.reply', correlationId: 'c-2', data: { v: 3, turnId: 't' } });
    const garbage = deliver('no es json');
    expect(channel.nack).toHaveBeenCalledWith(future, false, false);
    expect(channel.nack).toHaveBeenCalledWith(garbage, false, false);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('ack/nack blindados: un canal cerrado no rompe nada', async () => {
    const broker = await start();
    broker.onReply(jest.fn());
    channel.ack.mockImplementation(() => {
      throw new Error('Channel closed');
    });
    expect(() => deliver({ pattern: 'globalvoice.turn.reply', correlationId: 'c', data: { v: 1, turnId: 't' } })).not.toThrow();
  });

  describe('globalvoice.commands (§6, C63)', () => {
    const command = (body: unknown) => {
      const msg = { content: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) };
      commands.consumer!(msg);
      return msg;
    };

    it('consume globalvoice.commands durable, de a uno, en un canal propio', async () => {
      await start();
      expect(commands.assertQueue).toHaveBeenCalledWith('globalvoice.commands', { durable: true });
      expect(commands.prefetch).toHaveBeenCalledWith(1);
      expect(commands.consume).toHaveBeenCalledWith('globalvoice.commands', expect.any(Function));
    });

    it('entrega el comando y confirma recién cuando terminó; un v mayor o basura, nack sin requeue', async () => {
      const broker = await start();
      let finish: () => void = () => undefined;
      const handler = jest.fn(() => new Promise<void>((resolve) => (finish = resolve)));
      broker.onCommand(handler);

      const msg = command({ pattern: 'health.check', correlationId: 'k-1', replyTo: 'globalvoice.rpc.reply', data: { v: 1 } });
      await until(() => handler.mock.calls.length > 0);
      expect(commands.ack).not.toHaveBeenCalled();
      finish();
      await until(() => commands.ack.mock.calls.length > 0);
      expect(commands.ack).toHaveBeenCalledWith(msg);

      const future = command({ pattern: 'health.check', data: { v: 3 } });
      const garbage = command('no es json');
      await until(() => commands.nack.mock.calls.length === 2);
      expect(commands.nack).toHaveBeenCalledWith(future, false, false);
      expect(commands.nack).toHaveBeenCalledWith(garbage, false, false);
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('un comando que falla se confirma igual (no queda en loop)', async () => {
      const broker = await start();
      broker.onCommand(async () => {
        throw new Error('boom');
      });
      const msg = command({ pattern: 'sip.provision', data: { v: 1 } });
      await until(() => commands.ack.mock.calls.length > 0);
      expect(commands.ack).toHaveBeenCalledWith(msg);
    });

    it('reply: a replyTo, con el correlationId del pedido y el patrón .reply; sin replyTo no responde', async () => {
      const broker = await start();
      expect(broker.reply({ pattern: 'health.check', timestamp: '', data: { v: 1 } }, { ok: true })).toBe(false);

      expect(broker.reply({ pattern: 'health.check', correlationId: 'k-9', replyTo: 'globalvoice.rpc.reply', timestamp: '', data: { v: 1 } }, { ok: true })).toBe(true);
      const [queue, content] = channel.sendToQueue.mock.calls.at(-1)!;
      expect(queue).toBe('globalvoice.rpc.reply');
      expect(JSON.parse(content.toString())).toMatchObject({ pattern: 'health.check.reply', correlationId: 'k-9', data: { v: 2, ok: true } });
    });
  });

  it('en modo local no se conecta a nada', () => {
    const broker = new GlobalbotBrokerService(fakeConfig({ GLOBALBOT_RABBITMQ_URL: 'amqp://pci-broker' }));
    broker.onModuleInit();
    expect(amqp.connect).not.toHaveBeenCalled();
  });
});
