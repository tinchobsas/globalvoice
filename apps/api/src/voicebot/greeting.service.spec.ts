import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeConfig } from '../config/testing';
import { GreetingService } from './greeting.service';
import { TtsService } from './tts.service';
import { RoomSpeakerService } from './room-speaker.service';
import { PiperSupervisor } from './piper-supervisor.service';

function build(env: Record<string, string> = {}) {
  const config = fakeConfig(env);
  const synthesize = jest.fn(async () => Buffer.from('mp3'));
  const decode = jest.fn(async () => ({ sampleRate: 16000, channels: 1, samples: new Int16Array(160) }));
  const listeners: Array<() => void> = [];
  const piper = { ready: true, onReady: (fn: () => void) => (listeners.push(fn), () => undefined) };
  const service = new GreetingService(
    config,
    { synthesize } as unknown as TtsService,
    { decode } as unknown as RoomSpeakerService,
    piper as unknown as PiperSupervisor,
  );
  const piperReady = () => {
    piper.ready = true;
    listeners.forEach((fn) => fn());
  };
  return { service, synthesize, decode, config, piper, piperReady };
}

describe('GreetingService', () => {
  it('elige el saludo por la hora de Buenos Aires (UTC-3)', () => {
    const { service } = build();
    const at = (utc: string) => service.period(new Date(utc));

    expect(at('2026-10-02T07:59:00Z')).toBe('night'); // 04:59
    expect(at('2026-10-02T08:00:00Z')).toBe('morning'); // 05:00
    expect(at('2026-10-02T14:59:00Z')).toBe('morning'); // 11:59
    expect(at('2026-10-02T15:00:00Z')).toBe('afternoon'); // 12:00
    expect(at('2026-10-02T22:59:00Z')).toBe('afternoon'); // 19:59
    expect(at('2026-10-02T23:00:00Z')).toBe('night'); // 20:00
  });

  it('arma el texto con la plantilla', () => {
    expect(build().service.text('morning')).toBe('Buenos días, soy tu asistente personal. ¿En qué puedo ayudarte hoy?');
    expect(build({ GLOBALVOICE_GREETING: '{saludo}, acá Juana.' }).service.text('night')).toBe('Buenas noches, acá Juana.');
  });

  it('graba cada saludo una sola vez y después lo lee del disco', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'greetings-'));
    try {
      const first = build({ GLOBALVOICE_GREETING_DIR: dir });
      const now = new Date('2026-10-02T15:00:00Z');
      const greeting = await first.service.current(now);
      await first.service.current(now);
      expect(greeting.text).toMatch(/^Buenas tardes/);
      expect(first.synthesize).toHaveBeenCalledTimes(1);
      expect(await readdir(dir)).toHaveLength(1);

      // Otra instancia (API reiniciada): no vuelve a llamar al TTS.
      const second = build({ GLOBALVOICE_GREETING_DIR: dir });
      await second.service.current(now);
      expect(second.synthesize).not.toHaveBeenCalled();

      // Otra voz: otro archivo.
      const otherVoice = build({ GLOBALVOICE_GREETING_DIR: dir, MINIMAX_TTS_VOICE_ID: 'otra' });
      await otherVoice.service.current(now);
      expect(otherVoice.synthesize).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('C60: pregraba los voiceLiterals de pci de a uno, y la segunda vez no llama al TTS', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'greetings-'));
    try {
      const { service, synthesize, config } = build({ GLOBALBOT_URL: 'http://pci', GLOBALVOICE_GREETING_DIR: dir });
      let active = 0;
      let maxActive = 0;
      synthesize.mockImplementation(async () => {
        maxActive = Math.max(maxActive, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return Buffer.from('mp3');
      });
      const settings = { LIVEKIT_URL: 'ws://lk', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's', GLOBALVOICE_ENABLED: 'true', MINIMAX_API_KEY: 'm', MINIMAX_TTS_VOICE_ID: 'v' };
      config.apply({ version: 1, settings, extensions: [], voiceLiterals: ['Bienvenido.', 'Seleccione una opción.', 'Gracias.'] });

      expect(await service.isRecorded('Bienvenido.')).toBe(false);
      await service.preloadLiterals();
      expect(synthesize).toHaveBeenCalledTimes(3);
      expect(maxActive).toBe(1); // sin ráfagas al TTS
      expect(await service.isRecorded('Seleccione una opción.')).toBe(true);
      expect(await readdir(dir)).toHaveLength(3);

      await service.preloadLiterals();
      expect(synthesize).toHaveBeenCalledTimes(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('C60: un literal que sonó en streaming se graba solo si es un texto fijo de los flujos', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'greetings-'));
    try {
      const { service, synthesize, config } = build({ GLOBALBOT_URL: 'http://pci', GLOBALVOICE_GREETING_DIR: dir });
      const settings = { LIVEKIT_URL: 'ws://lk', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's', GLOBALVOICE_ENABLED: 'true', MINIMAX_API_KEY: 'm', MINIMAX_TTS_VOICE_ID: 'v' };
      config.apply({ version: 1, settings, extensions: [], voiceLiterals: ['Seleccione una opción.'] });

      service.remember('Voy a registrar lo siguiente: se me rompió la impresora.'); // armado con lo que dijo el usuario
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(synthesize).not.toHaveBeenCalled();
      expect(await readdir(dir)).toHaveLength(0);

      service.remember('Seleccione una opción.');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(synthesize).toHaveBeenCalledTimes(1);
      expect(await service.isRecorded('Seleccione una opción.')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('C60: en modo local (sin voiceLiterals) un literal en streaming no se graba', async () => {
    const { service, synthesize } = build({ GLOBALVOICE_ENABLED: 'true' });
    service.remember('Hola.');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('C60: sin voiceLiterals no pregraba nada', async () => {
    const { service, synthesize } = build({ GLOBALVOICE_ENABLED: 'true' });
    await service.preloadLiterals();
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('C65: con pci pregraba también los avisos de espera (sin los de {label}), de a uno, y graba uno que sonó en streaming', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'greetings-'));
    try {
      const { service, synthesize, config } = build({ GLOBALBOT_URL: 'http://pci', GLOBALVOICE_GREETING_DIR: dir });
      const settings = {
        LIVEKIT_URL: 'ws://lk',
        LIVEKIT_API_KEY: 'k',
        LIVEKIT_API_SECRET: 's',
        GLOBALVOICE_ENABLED: 'true',
        MINIMAX_API_KEY: 'm',
        MINIMAX_TTS_VOICE_ID: 'v',
        GLOBALVOICE_WAIT_TEXTS: 'Sigo acá.\nDame un segundito.',
        GLOBALVOICE_WAIT_TEXTS_SOURCE: 'Estoy consultando {label}.\nBusco la información.',
      };
      config.apply({ version: 1, settings, extensions: [], voiceLiterals: ['Gracias.', 'Sigo acá.'] });

      await service.preloadLiterals();
      expect(synthesize).toHaveBeenCalledTimes(4); // Gracias, Sigo acá (una vez), Dame un segundito, Busco la información
      expect(await service.isRecorded('Busco la información.')).toBe(true);

      service.remember('Dame un segundito.');
      service.remember('Estoy consultando el clima.'); // la expansión de {label} la manda pci en voiceLiterals
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(synthesize).toHaveBeenCalledTimes(4); // ya estaba en memoria; el de {label} no se graba
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('si la voz cambia en caliente, no reusa el audio que tenía en memoria', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'greetings-'));
    try {
      const env: Record<string, string> = { GLOBALVOICE_GREETING_DIR: dir, MINIMAX_TTS_VOICE_ID: 'una' };
      const { service, synthesize } = build(env);
      const now = new Date('2026-10-02T15:00:00Z');
      await service.current(now);
      env.MINIMAX_TTS_VOICE_ID = 'otra';
      await service.current(now);
      expect(synthesize).toHaveBeenCalledTimes(2);
      expect(await readdir(dir)).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('C68: con Piper arrancando no pregraba nada; lo hace cuando Piper responde', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'greetings-'));
    try {
      const { service, synthesize, piper, piperReady, config } = build({
        GLOBALVOICE_ENABLED: 'true',
        GLOBALVOICE_TTS_PROVIDER: 'piper',
        PIPER_URL: 'http://127.0.0.1:5000',
        GLOBALVOICE_GREETING_DIR: dir,
      });
      jest.spyOn(config, 'voiceLiterals', 'get').mockReturnValue(['Hola, te paso con alguien.']);
      piper.ready = false;
      service.onModuleInit();
      await service.preloadLiterals();
      service.remember('Hola, te paso con alguien.');
      await new Promise((done) => setImmediate(done));
      expect(synthesize).not.toHaveBeenCalled();

      piperReady();
      await new Promise((done) => setTimeout(done, 20));
      expect(synthesize).toHaveBeenCalledWith('Hola, te paso con alguien.');
      expect((await readdir(dir)).every((file) => file.endsWith('.wav'))).toBe(true);
      service.onModuleDestroy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
