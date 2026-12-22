import { AddressInfo } from 'node:net';
import { Controller, INestApplication, Post, UseGuards } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { fakeConfig } from '../config/testing';
import { VoicebotConfig } from '../config/voicebot-config';
import { ApiTokenGuard } from './api-token';

/** Un endpoint cualquiera con el guard, como /health y /sip/*. */
@Controller('protegido')
@UseGuards(ApiTokenGuard)
class ProtectedController {
  @Post()
  run(): { ok: boolean } {
    return { ok: true };
  }
}

/** Token del voicebot en los endpoints HTTP propios (contrato §2, C43). /calls* no lo usan: ver su spec. */
describe('GLOBALVOICE_API_TOKEN en los endpoints HTTP', () => {
  let app: INestApplication;
  let base: string;

  async function start(env: Record<string, string>) {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProtectedController],
      providers: [{ provide: VoicebotConfig, useValue: fakeConfig(env) }],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }

  const post = async (token?: string) =>
    (await fetch(`${base}/protegido`, { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {} })).status;

  afterEach(async () => {
    await app.close();
  });

  it('sin el token (o con otro) → 401; con el token, pasa', async () => {
    await start({ GLOBALVOICE_API_TOKEN: 'secreto' });
    expect(await post()).toBe(401);
    expect(await post('otro')).toBe(401);
    expect(await post('secreto')).toBe(201);
  });

  it('con pci y sin GLOBALVOICE_API_TOKEN no pasa nadie (falla cerrado)', async () => {
    await start({ GLOBALBOT_URL: 'http://pci' });
    expect(await post()).toBe(401);
    expect(await post('algo')).toBe(401);
  });

  it('en modo local sin GLOBALVOICE_API_TOKEN queda abierto (dev sin pci)', async () => {
    await start({});
    expect(await post()).toBe(201);
  });
});
