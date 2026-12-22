import { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { fakeConfig } from '../config/testing';
import { VoicebotConfig } from '../config/voicebot-config';
import { LiveKitService } from '../livekit/livekit.service';
import { ActiveCallsService } from './active-calls.service';
import { HealthController } from './health.controller';
import { HealthService } from './health.service';
import { TtsService } from './tts.service';
import { VoicebotQueueConsumer } from './voicebot-queue.consumer';

describe('GET /health', () => {
  let app: INestApplication;
  let base: string;
  const listRooms = jest.fn(async () => []);
  const consumer = { connected: true as boolean | null };
  const tts = { piperUp: jest.fn(async (): Promise<boolean | null> => null) };

  async function start(env: Record<string, string>) {
    const calls = new ActiveCallsService();
    calls.add({ kind: 'sip', key: 'int-201_a', callId: 'int-201_a', route: { listen: 'int-201_a-escucha', speak: 'int-201_a' } });
    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        HealthService,
        { provide: VoicebotConfig, useValue: fakeConfig(env) },
        { provide: LiveKitService, useValue: { rooms: { listRooms } } },
        { provide: VoicebotQueueConsumer, useValue: consumer },
        { provide: ActiveCallsService, useValue: calls },
        { provide: TtsService, useValue: tts },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }

  const get = async (token?: string) => {
    const response = await fetch(`${base}/health`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: response.status, body: await response.json() };
  };

  afterEach(async () => {
    await app.close();
    listRooms.mockReset().mockResolvedValue([]);
    consumer.connected = true;
    tts.piperUp.mockReset().mockResolvedValue(null);
  });

  it('pide el token del voicebot: sin token o con otro → 401', async () => {
    await start({ GLOBALVOICE_API_TOKEN: 'secreto', MINIMAX_API_KEY: 'm' });
    expect((await get()).status).toBe(401);
    expect((await get('otro')).status).toBe(401);
    expect((await get('secreto')).status).toBe(200);
  });

  it('con pci y sin GLOBALVOICE_API_TOKEN no contesta a nadie (falla cerrado)', async () => {
    await start({ GLOBALBOT_URL: 'http://pci' });
    expect((await get()).status).toBe(401);
    expect((await get('cualquiera')).status).toBe(401);
  });

  it('devuelve los campos de health.check (§6)', async () => {
    await start({ GLOBALVOICE_API_TOKEN: 'secreto', MINIMAX_API_KEY: 'm' });
    expect((await get('secreto')).body).toEqual({ ok: true, livekit: true, rabbitmq: true, minimax: true, piper: null, configVersion: null, activeCalls: 1 });
  });

  it('LiveKit caído, sin consumir o sin key de MiniMax → ok: false; rabbitmq null si no se usa', async () => {
    await start({ GLOBALVOICE_API_TOKEN: 'secreto' });
    listRooms.mockRejectedValue(new Error('caído'));
    consumer.connected = null;
    expect((await get('secreto')).body).toMatchObject({ ok: false, livekit: false, rabbitmq: null, minimax: false });
  });

  it('con Piper como TTS informa si contesta, y caído da ok: false (C66)', async () => {
    await start({ GLOBALVOICE_API_TOKEN: 'secreto', MINIMAX_API_KEY: 'm' });
    tts.piperUp.mockResolvedValue(true);
    expect((await get('secreto')).body).toMatchObject({ ok: true, piper: true });
    tts.piperUp.mockResolvedValue(false);
    expect((await get('secreto')).body).toMatchObject({ ok: false, piper: false });
  });
});
