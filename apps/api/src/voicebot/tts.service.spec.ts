import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { fakeConfig } from '../config/testing';
import { invalidSettings } from '../config/env.validation';
import { ElevenLabsTtsService } from './elevenlabs-tts.service';
import { MinimaxTtsService } from './minimax-tts.service';
import { PiperTtsService, resample } from './piper-tts.service';
import { encodeWav, TtsService, ttsVoiceKey } from './tts.service';

/** Servidor de piper-tts falso: WAV de 1 s a 22 050 Hz con un tono de 440 Hz. */
function fakePiper() {
  const requests: Record<string, unknown>[] = [];
  let fail = false;
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    if (req.method === 'GET' && req.url === '/info') return res.end('{}');
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    if (fail) {
      res.statusCode = 500;
      return res.end('boom');
    }
    const tone = new Int16Array(22050);
    for (let i = 0; i < tone.length; i += 1) tone[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 22050));
    res.setHeader('content-type', 'audio/wav');
    res.end(encodeWav(tone, 22050));
  });
  return {
    requests,
    setFail: (value: boolean) => (fail = value),
    start: () => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))),
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function collect(stream: AsyncGenerator<Int16Array>): Promise<Int16Array[]> {
  const chunks: Int16Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

describe('TTS con Piper (C66)', () => {
  const piper = fakePiper();
  let url: string;
  const minimaxStream = jest.fn(async function* () {
    yield new Int16Array([1, 2, 3]);
  });

  beforeAll(async () => (url = await piper.start()));
  afterAll(() => piper.stop());
  beforeEach(() => {
    piper.requests.length = 0;
    piper.setFail(false);
    minimaxStream.mockClear();
  });

  function build(env: Record<string, string>) {
    const config = fakeConfig({ GLOBALVOICE_TTS_PROVIDER: 'piper', PIPER_URL: url, CALL_AUDIO_SAMPLE_RATE: '16000', ...env });
    const minimax = { streamSampleRate: 16000, stream: minimaxStream, synthesize: jest.fn() } as unknown as MinimaxTtsService;
    return new TtsService(config, minimax, new PiperTtsService(config), new ElevenLabsTtsService(config));
  }

  it('pide la oración a Piper con la voz y las escalas, y la entrega remuestreada a la tasa de la llamada', async () => {
    const tts = build({ PIPER_VOICE: 'es_AR-daniela-high', PIPER_LENGTH_SCALE: '1.2', PIPER_NOISE_SCALE: '0.8', PIPER_NOISE_W_SCALE: '1' });
    const chunks = await collect(tts.stream('Hola, ¿cómo estás?'));
    expect(piper.requests).toEqual([{ text: 'Hola, ¿cómo estás?', voice: 'es_AR-daniela-high', length_scale: 1.2, noise_scale: 0.8, noise_w_scale: 1 }]);
    expect(chunks.reduce((n, c) => n + c.length, 0)).toBe(16000); // 1 s a 16 kHz
    expect(chunks[0].length).toBe(1600); // de a 100 ms
    expect(new Set(chunks.map((c) => c.buffer)).size).toBe(chunks.length); // cada pedazo con su buffer
    expect(minimaxStream).not.toHaveBeenCalled();
  });

  it('Piper caído con MINIMAX_TTS_VOICE_ID: la oración sale por MiniMax', async () => {
    piper.setFail(true);
    const tts = build({ MINIMAX_TTS_VOICE_ID: 'voz', MINIMAX_API_KEY: 'k' });
    expect(await collect(tts.stream('Hola'))).toEqual([new Int16Array([1, 2, 3])]);
    expect(minimaxStream).toHaveBeenCalledWith('Hola', undefined);
  });

  it('Piper caído sin voz de MiniMax: el turno falla', async () => {
    piper.setFail(true);
    await expect(collect(build({ MINIMAX_API_KEY: 'k' }).stream('Hola'))).rejects.toThrow(/Piper respondió HTTP 500/);
    expect(minimaxStream).not.toHaveBeenCalled();
  });

  it('el pregrabado sale como WAV a CALL_AUDIO_SAMPLE_RATE, sin respaldo', async () => {
    const wav = await build({ CALL_AUDIO_SAMPLE_RATE: '24000' }).synthesize('Hola');
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(24000);
    piper.setFail(true);
    await expect(build({ MINIMAX_TTS_VOICE_ID: 'voz', MINIMAX_API_KEY: 'k' }).synthesize('Hola')).rejects.toThrow();
  });

  it('health: piperUp contesta según el servidor, null con MiniMax', async () => {
    expect(await build({}).piperUp()).toBe(true);
    expect(await build({ PIPER_URL: 'http://127.0.0.1:1' }).piperUp()).toBe(false);
    expect(await build({ GLOBALVOICE_TTS_PROVIDER: 'minimax' }).piperUp()).toBeNull();
  });

  it('con minimax la clave de voz de los pregrabados queda igual que antes de C66', () => {
    const env = { MINIMAX_TTS_MODEL: 'speech-2.8-turbo', MINIMAX_TTS_VOICE_ID: 'v', MINIMAX_TTS_SPEED: '1.3', MINIMAX_TTS_LANGUAGE: 'Spanish' };
    expect(ttsVoiceKey(fakeConfig(env))).toBe('speech-2.8-turbo|v|1.3|Spanish');
    expect(ttsVoiceKey(fakeConfig({ ...env, GLOBALVOICE_TTS_PROVIDER: 'piper' }))).toBe('piper|es_AR-daniela-high|1|0.8|1');
  });
});

describe('resample', () => {
  it('conserva un tono por debajo de la nueva Nyquist y quita uno por encima', () => {
    const tone = (hz: number) => {
      const s = new Int16Array(22050);
      for (let i = 0; i < s.length; i += 1) s[i] = Math.round(10000 * Math.sin((2 * Math.PI * hz * i) / 22050));
      return s;
    };
    const rms = (s: Int16Array) => Math.sqrt(s.slice(500, -500).reduce((a, v) => a + v * v, 0) / (s.length - 1000));
    expect(rms(resample(tone(1000), 22050, 16000))).toBeGreaterThan(6500); // ~7071 sin pérdida
    expect(rms(resample(tone(10000), 22050, 16000))).toBeLessThan(700); // 10 kHz no entra en 16 kHz
  });
});

describe('validación del TTS (C66)', () => {
  const base = { LIVEKIT_URL: 'ws://lk', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's', GLOBALVOICE_ENABLED: 'true', MINIMAX_API_KEY: 'm' };
  const check = (env: Record<string, string>) => invalidSettings((key) => ({ ...base, ...env } as Record<string, string>)[key]);

  it('minimax pide la voz; piper pide PIPER_URL y no la voz de MiniMax', () => {
    expect(check({})).toMatch(/MINIMAX_TTS_VOICE_ID/);
    expect(check({ GLOBALVOICE_TTS_PROVIDER: 'piper' })).toMatch(/PIPER_URL/);
    expect(check({ GLOBALVOICE_TTS_PROVIDER: 'piper', PIPER_URL: 'http://127.0.0.1:5000' })).toBeUndefined();
  });

  it('rechaza un proveedor desconocido y escalas fuera de rango; vacío usa el default', () => {
    expect(check({ GLOBALVOICE_TTS_PROVIDER: 'otro' })).toMatch(/minimax, piper o elevenlabs/);
    const piper = { GLOBALVOICE_TTS_PROVIDER: 'piper', PIPER_URL: 'http://127.0.0.1:5000' };
    expect(check({ ...piper, PIPER_LENGTH_SCALE: '3' })).toMatch(/PIPER_LENGTH_SCALE/);
    expect(check({ ...piper, PIPER_NOISE_SCALE: 'x' })).toMatch(/PIPER_NOISE_SCALE/);
    expect(check({ ...piper, PIPER_NOISE_W_SCALE: '' })).toBeUndefined();
  });
});

/** ElevenLabs falso: PCM16 crudo en pedazos impares (un sample partido entre dos). */
function fakeElevenLabs() {
  const requests: Array<{ url: string; key: string | undefined; body: Record<string, unknown> }> = [];
  let status = 200;
  let busy = 0;
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url ?? '', key: req.headers['xi-api-key'] as string | undefined, body: JSON.parse(body) });
    if (busy > 0) {
      busy -= 1;
      res.statusCode = 429;
      return res.end('{"detail":"too_many_concurrent_requests"}');
    }
    if (status !== 200) {
      res.statusCode = status;
      return res.end('{"detail":"no"}');
    }
    const pcm = Buffer.alloc(3200); // 100 ms a 16 kHz
    for (let i = 0; i < 1600; i += 1) pcm.writeInt16LE(i, i * 2);
    res.setHeader('content-type', 'audio/pcm');
    res.write(pcm.subarray(0, 1001));
    setTimeout(() => res.end(pcm.subarray(1001)), 10);
  });
  return {
    requests,
    setStatus: (value: number) => (status = value),
    setBusy: (value: number) => (busy = value),
    start: () => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))),
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('TTS con ElevenLabs (C74)', () => {
  const eleven = fakeElevenLabs();
  let url: string;
  const minimaxStream = jest.fn(async function* () {
    yield new Int16Array([1, 2, 3]);
  });

  beforeAll(async () => (url = await eleven.start()));
  afterAll(() => eleven.stop());
  beforeEach(() => {
    eleven.requests.length = 0;
    eleven.setStatus(200);
    minimaxStream.mockClear();
  });

  function build(env: Record<string, string>) {
    const config = fakeConfig({
      GLOBALVOICE_TTS_PROVIDER: 'elevenlabs',
      ELEVENLABS_BASE_URL: url,
      ELEVENLABS_API_KEY: 'clave',
      ELEVENLABS_VOICE_ID: 'voz1',
      CALL_AUDIO_SAMPLE_RATE: '16000',
      ...env,
    });
    const minimax = { streamSampleRate: 16000, stream: minimaxStream, synthesize: jest.fn() } as unknown as MinimaxTtsService;
    return new TtsService(config, minimax, new PiperTtsService(config), new ElevenLabsTtsService(config));
  }

  it('pide PCM a la tasa de la llamada con voz, modelo, idioma y ajustes, y rearma los samples partidos', async () => {
    const tts = build({ ELEVENLABS_SPEED: '1.1', ELEVENLABS_STABILITY: '0.5' });
    const chunks = await collect(tts.stream('**Hola**, ¿cómo estás?'));
    expect(eleven.requests).toEqual([
      {
        url: '/v1/text-to-speech/voz1/stream?output_format=pcm_16000',
        key: 'clave',
        body: { text: 'Hola, ¿cómo estás?', model_id: 'eleven_flash_v2_5', language_code: 'es', voice_settings: { stability: 0.5, speed: 1.1 } },
      },
    ]);
    const all = Int16Array.from(chunks.flatMap((c) => Array.from(c)));
    expect(all.length).toBe(1600);
    expect(all[500]).toBe(500); // el sample partido entre los dos pedazos quedó entero
    expect(minimaxStream).not.toHaveBeenCalled();
  });

  it('sin ajustes no manda voice_settings; con idioma auto no manda language_code', async () => {
    await collect(build({ ELEVENLABS_LANGUAGE: 'auto' }).stream('Hola'));
    expect(eleven.requests[0].body).toEqual({ text: 'Hola', model_id: 'eleven_flash_v2_5' });
  });

  it('caído antes de dar audio, con voz de MiniMax: la oración sale por MiniMax; sin ella, falla', async () => {
    eleven.setStatus(402);
    expect(await collect(build({ MINIMAX_TTS_VOICE_ID: 'v', MINIMAX_API_KEY: 'k' }).stream('Hola'))).toEqual([new Int16Array([1, 2, 3])]);
    await expect(collect(build({}).stream('Hola'))).rejects.toThrow(/ElevenLabs respondió HTTP 402/);
  });

  it('429 (demasiados pedidos a la vez): reintenta con espera y entrega el audio', async () => {
    eleven.setBusy(2);
    const chunks = await collect(build({}).stream('Hola'));
    expect(eleven.requests).toHaveLength(3);
    expect(chunks.reduce((n, c) => n + c.length, 0)).toBe(1600);
    expect(minimaxStream).not.toHaveBeenCalled();
  });

  it('el pregrabado sale como WAV; la clave de voz y la extensión cambian con el proveedor', async () => {
    const tts = build({});
    const wav = await tts.synthesize('Hola');
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(tts.fileExtension).toBe('wav');
    expect(await tts.piperUp()).toBeNull();
    expect(ttsVoiceKey(fakeConfig({ GLOBALVOICE_TTS_PROVIDER: 'elevenlabs', ELEVENLABS_VOICE_ID: 'voz1' }))).toBe(
      'elevenlabs|eleven_flash_v2_5|voz1|es|||',
    );
  });
});

describe('validación del TTS con ElevenLabs (C74)', () => {
  const base = { LIVEKIT_URL: 'ws://lk', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's', GLOBALVOICE_ENABLED: 'true', MINIMAX_API_KEY: 'm' };
  const check = (env: Record<string, string>) => invalidSettings((key) => ({ ...base, ...env } as Record<string, string>)[key]);

  it('pide la key y la voz, y controla los rangos', () => {
    expect(check({ GLOBALVOICE_TTS_PROVIDER: 'elevenlabs' })).toMatch(/ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID/);
    const ok = { GLOBALVOICE_TTS_PROVIDER: 'elevenlabs', ELEVENLABS_API_KEY: 'x', ELEVENLABS_VOICE_ID: 'v' };
    expect(check(ok)).toBeUndefined();
    expect(check({ ...ok, ELEVENLABS_SPEED: '2' })).toMatch(/ELEVENLABS_SPEED/);
    expect(check({ ...ok, ELEVENLABS_STABILITY: '' })).toBeUndefined();
  });

  it('con otro proveedor, la key de ElevenLabs no hace falta', () => {
    expect(check({ GLOBALVOICE_TTS_PROVIDER: 'piper', PIPER_URL: 'http://127.0.0.1:5000' })).toBeUndefined();
  });
});
