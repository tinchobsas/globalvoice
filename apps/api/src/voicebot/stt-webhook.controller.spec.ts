import { createHmac, randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { fakeConfig } from '../config/testing';
import { VoicebotConfig } from '../config/voicebot-config';
import { ActiveCallsService } from './active-calls.service';
import { ConversationService } from './conversation.service';
import { SttJwtGuard } from './stt-jwt.guard';
import { SttWebhookController } from './stt-webhook.controller';

/**
 * Sink HTTP multi-llamada (contrato §4, C63): el stt manda cada evento a STT_HTTP_URL con
 * ?room=<callKey> y JWT HS256. Por HTTP de verdad, como lo llama el worker del stt.
 */

const SECRET = 'secreto-del-sink';

function bearer() {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ iss: 'stt-service', iat, exp: iat + 60, jti: randomUUID() })}`;
  return `Bearer ${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
}

const transcript = (text: string) => ({ type: 'transcript', text, start: 0, end: 1, language: 'es', timestamp: new Date().toISOString() });

describe('POST /stt/transcripts (sink HTTP multi-llamada, §4)', () => {
  let app: INestApplication;
  let base: string;
  const conversation = { enqueue: jest.fn(() => true), speechSignal: jest.fn() };

  async function start(env: Record<string, string> = {}) {
    const calls = new ActiveCallsService();
    calls.add({ kind: 'sip', key: 'int-201_a', callId: 'int-201_a', route: { listen: 'int-201_a-escucha', speak: 'int-201_a' } });
    calls.add({ kind: 'sip', key: 'out-b', callId: 'out-b', route: { listen: 'out-b-escucha', speak: 'out-b' } });
    const moduleRef = await Test.createTestingModule({
      controllers: [SttWebhookController],
      providers: [
        SttJwtGuard,
        { provide: VoicebotConfig, useValue: fakeConfig({ GLOBALVOICE_ENABLED: 'true', GLOBALVOICE_SOURCE: 'http', STT_HTTP_JWT_SECRET: SECRET, ...env }) },
        { provide: ConversationService, useValue: conversation },
        { provide: ActiveCallsService, useValue: calls },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }

  const post = async (room: string | undefined, body: unknown, auth = bearer()) => {
    const response = await fetch(`${base}/stt/transcripts${room ? `?room=${encodeURIComponent(room)}` : ''}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: auth },
      body: JSON.stringify(body),
    });
    return response.status;
  };

  afterEach(async () => {
    await app.close();
    jest.clearAllMocks();
  });

  it('cada evento va a la charla de su llamada según ?room=<callKey>, entrante o saliente', async () => {
    await start();
    expect(await post('int-201_a', transcript('hola'))).toBe(204);
    expect(await post('out-b', transcript('chau'))).toBe(204);

    expect(conversation.enqueue).toHaveBeenCalledWith({ listen: 'int-201_a-escucha', speak: 'int-201_a' }, expect.objectContaining({ text: 'hola' }));
    expect(conversation.enqueue).toHaveBeenCalledWith({ listen: 'out-b-escucha', speak: 'out-b' }, expect.objectContaining({ text: 'chau' }));
  });

  it('las señales del VAD también llegan por HTTP', async () => {
    await start();
    expect(await post('int-201_a', { type: 'speech_started', timestamp: new Date().toISOString() })).toBe(204);
    expect(conversation.speechSignal).toHaveBeenCalledWith({ listen: 'int-201_a-escucha', speak: 'int-201_a' }, 'speech_started');
  });

  it('lo que no es de una llamada activa (o sin room) se descarta con 204: el stt no reintenta', async () => {
    await start();
    expect(await post('int-201_cortada', transcript('hola'))).toBe(204);
    expect(await post(undefined, transcript('hola'))).toBe(204);
    expect(conversation.enqueue).not.toHaveBeenCalled();
  });

  it('sin JWT válido → 401; body inválido → 400; con GLOBALVOICE_SOURCE=amqp → 404', async () => {
    await start();
    expect(await post('int-201_a', transcript('hola'), 'Bearer x.y.z')).toBe(401);
    expect(await post('int-201_a', { nada: true })).toBe(400);
    await app.close();

    await start({ GLOBALVOICE_SOURCE: 'amqp' });
    expect(await post('int-201_a', transcript('hola'))).toBe(404);
    expect(conversation.enqueue).not.toHaveBeenCalled();
  });
});
