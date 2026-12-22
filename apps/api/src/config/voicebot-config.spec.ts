import { ConfigChange, EXTENSIONS_KEY } from './voicebot-config';
import { fakeConfig } from './testing';

const VALID = { LIVEKIT_URL: 'ws://lk', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' };
const settings = (extra: Record<string, string> = {}) => ({ ...VALID, ...extra });

describe('VoicebotConfig', () => {
  it('sin PCI_URL usa el .env y está lista desde el arranque', () => {
    const config = fakeConfig({ VOICEBOT_ENABLED: 'true', X: 'local' });
    expect(config.pciMode).toBe(false);
    expect(config.ready).toBe(true);
    expect(config.get('VOICEBOT_ENABLED')).toBe('true');
    expect(config.get('X')).toBe('local');
  });

  it('con PCI_URL no arranca nada hasta tener la config de pci', () => {
    const config = fakeConfig({ PCI_URL: 'http://pci', PCI_SERVICE_TOKEN: 't', VOICEBOT_ENABLED: 'true' });
    expect(config.ready).toBe(false);
    expect(config.get('VOICEBOT_ENABLED', 'true')).toBe('false');

    const watcher = jest.fn();
    config.watch(['VOICEBOT_ENABLED'], watcher);
    expect(watcher).not.toHaveBeenCalled();

    expect(config.apply({ version: 1, settings: settings({ VOICEBOT_ENABLED: 'false' }), extensions: [] })).toBe(true);
    expect(config.ready).toBe(true);
    expect(config.version).toBe(1);
    expect(config.get('VOICEBOT_ENABLED')).toBe('false');
  });

  it('pci pisa al .env; un valor vacío cuenta como ausente', () => {
    const config = fakeConfig({ PCI_URL: 'http://pci', A: 'local-a', B: 'local-b' });
    config.apply({ version: 1, settings: settings({ A: 'pci-a', B: '' }), extensions: [] });
    expect(config.get('A')).toBe('pci-a');
    expect(config.get('B')).toBe('local-b');
    expect(config.get('C', 'default')).toBe('default');
    expect(() => config.getOrThrow('C')).toThrow('C');
  });

  it('localValue solo mira el .env', () => {
    const config = fakeConfig({ PCI_URL: 'http://pci', PCI_SERVICE_TOKEN: 'local' });
    config.apply({ version: 1, settings: settings({ PCI_SERVICE_TOKEN: 'pci' }), extensions: [] });
    expect(config.localValue('PCI_SERVICE_TOKEN')).toBe('local');
  });

  it('al arrancar acepta cualquier versión; después ignora las que no son nuevas', () => {
    const config = fakeConfig({ PCI_URL: 'http://pci' });
    expect(config.apply({ version: 40, settings: settings({ A: '1' }), extensions: [] })).toBe(true);
    expect(config.apply({ version: 40, settings: settings({ A: '2' }), extensions: [] })).toBe(false);
    expect(config.apply({ version: 39, settings: settings({ A: '3' }), extensions: [] })).toBe(false);
    expect(config.get('A')).toBe('1');
    expect(config.apply({ version: 41, settings: settings({ A: '4' }), extensions: [] })).toBe(true);
    expect(config.get('A')).toBe('4');
  });

  it('rechaza una config inválida y se queda con la anterior', () => {
    const config = fakeConfig({ PCI_URL: 'http://pci' });
    config.apply({ version: 1, settings: settings({ A: '1' }), extensions: [] });

    // Voicebot prendido sin la key de MiniMax.
    expect(config.apply({ version: 2, settings: settings({ A: '2', VOICEBOT_ENABLED: 'true' }), extensions: [] })).toBe(false);
    expect(config.get('A')).toBe('1');
    expect(config.version).toBe(1);
  });

  it('la primera config inválida deja al voicebot sin arrancar', () => {
    const config = fakeConfig({ PCI_URL: 'http://pci' });
    expect(config.apply({ version: 1, settings: { VOICEBOT_ENABLED: 'true' }, extensions: [] })).toBe(false);
    expect(config.ready).toBe(false);
  });

  it('avisa a cada watcher solo cuando cambian sus claves, con el valor anterior', async () => {
    const config = fakeConfig({ PCI_URL: 'http://pci' });
    const changes: ConfigChange[] = [];
    const tts = jest.fn((change: ConfigChange) => changes.push(change));
    const livekit = jest.fn();
    config.watch(['MINIMAX_TTS_SPEED'], tts);
    config.watch(['LIVEKIT_URL'], livekit);

    config.apply({ version: 1, settings: settings({ MINIMAX_TTS_SPEED: '1' }), extensions: [] });
    config.apply({ version: 2, settings: settings({ MINIMAX_TTS_SPEED: '1.2' }), extensions: [] });
    config.apply({ version: 3, settings: settings({ MINIMAX_TTS_SPEED: '1.2' }), extensions: [] });
    await new Promise((resolve) => setImmediate(resolve));

    expect(tts).toHaveBeenCalledTimes(2);
    expect(changes[0].first).toBe(true);
    expect(changes[1].first).toBe(false);
    expect([...changes[1].keys]).toEqual(['MINIMAX_TTS_SPEED']);
    expect(changes[1].previous('MINIMAX_TTS_SPEED')).toBe('1');
    expect(livekit).toHaveBeenCalledTimes(1); // solo el arranque
  });

  it('un watcher registrado con la config lista arranca en el acto', async () => {
    const config = fakeConfig({});
    const fn = jest.fn();
    config.watch(['X'], fn);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fn).toHaveBeenCalledWith(expect.objectContaining({ first: true }));
  });

  it('las llamadas a un watcher van de a una', async () => {
    const config = fakeConfig({ PCI_URL: 'http://pci' });
    const order: string[] = [];
    config.watch(['A'], async (change) => {
      order.push(`inicio ${change.first ? 'primero' : 'cambio'}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push('fin');
    });
    config.apply({ version: 1, settings: settings({ A: '1' }), extensions: [] });
    config.apply({ version: 2, settings: settings({ A: '2' }), extensions: [] });
    // Espera por condición, no por tiempo fijo: con la suite entera en paralelo 80 ms no alcanzaban.
    for (const until = Date.now() + 2000; order.length < 4 && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(['inicio primero', 'fin', 'inicio cambio', 'fin']);
  });

  it('un cambio en los internos se avisa como @extensions', async () => {
    const config = fakeConfig({ PCI_URL: 'http://pci' });
    const fn = jest.fn();
    config.watch([EXTENSIONS_KEY], fn);
    const ext = { id: 'e1', number: '201', name: 'Mesa', tenantId: 't', flowId: null, enabled: true };
    config.apply({ version: 1, settings: settings(), extensions: [] });
    config.apply({ version: 2, settings: settings(), extensions: [ext] });
    await new Promise((resolve) => setImmediate(resolve));
    expect(fn).toHaveBeenCalledTimes(2);
    expect(config.extensions).toEqual([ext]);
  });
});
