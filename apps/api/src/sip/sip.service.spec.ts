import { Logger } from '@nestjs/common';
import { fakeConfig } from '../config/testing';
import { SIPTransport } from '@livekit/protocol';
import { SipService } from './sip.service';

const env: Record<string, string> = {
  LIVEKIT_URL: 'ws://localhost:7880',
  LIVEKIT_API_KEY: 'devkey',
  LIVEKIT_API_SECRET: 'devsecret0000000000000000000000000000000000000',
  LIVEKIT_ROOM: 'demo',
  SIP_TRUNK_NAME: 'voicebot-out',
  SIP_TRUNK_ADDRESS: 'sip.carrier.example',
  SIP_RINGING_TIMEOUT: '30',
};

const config = fakeConfig(env);

/** Stub del SipClient interno: no queremos tocar la red en los tests. */
function withClient(service: SipService, client: Record<string, unknown>) {
  (service as unknown as { client: unknown }).client = client;
  return service;
}

describe('SipService', () => {
  it('reusa el trunk existente en vez de crear uno nuevo', async () => {
    const createSipOutboundTrunk = jest.fn();
    const service = withClient(new SipService(config), {
      listSipOutboundTrunk: async () => [{ sipTrunkId: 'ST_1', name: 'voicebot-out' }],
      createSipOutboundTrunk,
    });

    await expect(service.ensureOutboundTrunk()).resolves.toMatchObject({ sipTrunkId: 'ST_1' });
    expect(createSipOutboundTrunk).not.toHaveBeenCalled();
  });

  it('exige SIP_TRUNK_NUMBER antes de pegarle a LiveKit', async () => {
    const createSipOutboundTrunk = jest.fn();
    const service = withClient(new SipService(config), {
      listSipOutboundTrunk: async () => [],
      createSipOutboundTrunk,
    });

    await expect(service.ensureOutboundTrunk()).rejects.toThrow(/SIP_TRUNK_NUMBER/);
    expect(createSipOutboundTrunk).not.toHaveBeenCalled();
  });

  it('disca esperando el answer y con el ring cortado a 30s', async () => {
    const createSipParticipant = jest.fn().mockResolvedValue({
      participantIdentity: 'sip-1',
      sipCallId: 'CALL_1',
    });
    const service = withClient(new SipService(config), {
      listSipOutboundTrunk: async () => [{ sipTrunkId: 'ST_1', name: 'voicebot-out' }],
      createSipParticipant,
    });

    await expect(service.dial('+5491122334455', 'sip-1')).resolves.toEqual({
      answered: true,
      room: 'demo',
      identity: 'sip-1',
      sipCallId: 'CALL_1',
    });

    const [trunkId, to, room, opts] = createSipParticipant.mock.calls[0];
    expect([trunkId, to, room]).toEqual(['ST_1', '+5491122334455', 'demo']);
    expect(opts).toMatchObject({ waitUntilAnswered: true, ringingTimeout: 30 });
  });

  it('puente (C71): mismo trunk, en el room de la llamada, con tono y el ring de GLOBALVOICE_TRANSFER_RING_MS; sin tocar el trunk', async () => {
    const createSipParticipant = jest.fn().mockResolvedValue({ participantIdentity: 'bridge-int-201_a' });
    const updateSipOutboundTrunk = jest.fn();
    const updateSipOutboundTrunkFields = jest.fn();
    const service = withClient(new SipService(config), {
      listSipOutboundTrunk: async () => [{ sipTrunkId: 'ST_1', name: 'voicebot-out' }],
      createSipParticipant,
      updateSipOutboundTrunk,
      updateSipOutboundTrunkFields,
    });

    await service.bridge('+5491112345678', 'int-201_a', 'bridge-int-201_a', 24500);
    const [trunkId, to, room, opts] = createSipParticipant.mock.calls[0];
    expect([trunkId, to, room]).toEqual(['ST_1', '+5491112345678', 'int-201_a']);
    expect(opts).toMatchObject({ participantIdentity: 'bridge-int-201_a', waitUntilAnswered: true, playDialtone: true, ringingTimeout: 25 });
    expect(updateSipOutboundTrunk).not.toHaveBeenCalled();
    expect(updateSipOutboundTrunkFields).not.toHaveBeenCalled();
  });

  it('devuelve answered=false cuando no atienden, sin lanzar', async () => {
    const service = withClient(new SipService(config), {
      listSipOutboundTrunk: async () => [{ sipTrunkId: 'ST_1', name: 'voicebot-out' }],
      createSipParticipant: async () => {
        throw new Error('no answer');
      },
    });

    await expect(service.dial('+5491100000000', 'sip-2')).resolves.toMatchObject({
      answered: false,
      reason: 'no answer',
    });
  });
});

describe('SipService: entrante (contrato §3.5, C40)', () => {
  const ext = (number: string, enabled = true) => ({ id: `e-${number}`, number, name: `Interno ${number}`, tenantId: 't1', flowId: null, enabled });
  /** VoicebotConfig en modo pci con estos internos y SIP_INBOUND_*. */
  const pciConfig = (extensions: ReturnType<typeof ext>[], settings: Record<string, string> = {}) => {
    const config = fakeConfig({ GLOBALBOT_URL: 'http://pci', GLOBALBOT_SERVICE_TOKEN: 't' });
    config.apply({ version: 1, settings: { ...env, SIP_INBOUND_ALLOWED_ADDRESSES: '192.168.1.169, 192.168.1.50', ...settings }, extensions });
    return config;
  };
  const inboundClient = (trunks: unknown[] = [], rules: unknown[] = []) => ({
    listSipInboundTrunk: jest.fn(async () => trunks),
    listSipDispatchRule: jest.fn(async () => rules),
    createSipInboundTrunk: jest.fn(async (name: string) => ({ sipTrunkId: 'ST_IN', name })),
    updateSipInboundTrunkFields: jest.fn(async (id: string) => ({ sipTrunkId: id, name: 'voicebot-in' })),
    createSipDispatchRule: jest.fn(async () => ({ sipDispatchRuleId: 'SDR_1', name: 'voicebot-in' })),
    updateSipDispatchRuleFields: jest.fn(async (id: string) => ({ sipDispatchRuleId: id, name: 'voicebot-in' })),
    deleteSipDispatchRule: jest.fn(),
  });

  it('crea el trunk con numbers = internos habilitados y UNA regla callee int- con randomize', async () => {
    const client = inboundClient();
    const service = withClient(new SipService(pciConfig([ext('201'), ext('202'), ext('203', false)])), client);

    await expect(service.ensureInbound()).resolves.toMatchObject({ trunk: { sipTrunkId: 'ST_IN' }, rule: { sipDispatchRuleId: 'SDR_1' }, extensions: 2 });
    expect(client.createSipInboundTrunk).toHaveBeenCalledWith('voicebot-in', ['201', '202'], {
      allowedAddresses: ['192.168.1.169', '192.168.1.50'],
      authUsername: '',
      authPassword: '',
    });
    expect(client.createSipDispatchRule).toHaveBeenCalledWith(
      { type: 'callee', roomPrefix: 'int-', randomize: true },
      { name: 'voicebot-in', trunkIds: ['ST_IN'] },
    );
  });

  it('lo que ya existe se actualiza: numbers del trunk y la regla vieja (direct) pasa a callee', async () => {
    const client = inboundClient([{ sipTrunkId: 'ST_IN', name: 'voicebot-in' }], [{ sipDispatchRuleId: 'SDR_OLD', name: 'voicebot-in' }]);
    const service = withClient(new SipService(pciConfig([ext('201')], { SIP_INBOUND_USERNAME: 'u', SIP_INBOUND_PASSWORD: 'p' })), client);

    await service.ensureInbound();
    expect(client.createSipInboundTrunk).not.toHaveBeenCalled();
    expect(client.createSipDispatchRule).not.toHaveBeenCalled();
    const [trunkId, trunkFields] = client.updateSipInboundTrunkFields.mock.calls[0] as unknown as [string, Record<string, { set: string[] } | string>];
    expect(trunkId).toBe('ST_IN');
    expect((trunkFields.numbers as { set: string[] }).set).toEqual(['201']);
    expect(trunkFields).toMatchObject({ authUsername: 'u', authPassword: 'p' });
    const [ruleId, ruleFields] = client.updateSipDispatchRuleFields.mock.calls[0] as unknown as [string, { trunkIds: { set: string[] }; rule: { rule: unknown } }];
    expect(ruleId).toBe('SDR_OLD');
    expect(ruleFields.trunkIds.set).toEqual(['ST_IN']);
    expect(ruleFields.rule.rule).toEqual({ case: 'dispatchRuleCallee', value: expect.objectContaining({ roomPrefix: 'int-', randomize: true }) });
  });

  it('sin internos habilitados borra la regla y no toca el trunk (numbers vacío aceptaría cualquier número)', async () => {
    const client = inboundClient([{ sipTrunkId: 'ST_IN', name: 'voicebot-in' }], [{ sipDispatchRuleId: 'SDR_1', name: 'voicebot-in' }]);
    const service = withClient(new SipService(pciConfig([ext('201', false)])), client);

    const setup = await service.ensureInbound();
    expect(setup.extensions).toBe(0);
    expect(setup.rule).toBeUndefined();
    expect(client.deleteSipDispatchRule).toHaveBeenCalledWith('SDR_1');
    expect(client.updateSipInboundTrunkFields).not.toHaveBeenCalled();
    expect(client.createSipDispatchRule).not.toHaveBeenCalled();
  });

  it('cuando vuelve a haber internos habilitados, la regla se recrea y el trunk filtra por ellos', async () => {
    const client = inboundClient([{ sipTrunkId: 'ST_IN', name: 'voicebot-in' }], []);
    const service = withClient(new SipService(pciConfig([ext('201')])), client);

    const setup = await service.ensureInbound();
    expect(setup.extensions).toBe(1);
    const [, trunkFields] = client.updateSipInboundTrunkFields.mock.calls[0] as unknown as [string, { numbers: { set: string[] } }];
    expect(trunkFields.numbers.set).toEqual(['201']);
    expect(client.createSipDispatchRule).toHaveBeenCalledWith(
      { type: 'callee', roomPrefix: 'int-', randomize: true },
      { name: 'voicebot-in', trunkIds: ['ST_IN'] },
    );
  });

  it('exige IPs permitidas o usuario y clave: los internos solos no son un filtro', async () => {
    const client = inboundClient();
    const service = withClient(new SipService(pciConfig([ext('201')], { SIP_INBOUND_ALLOWED_ADDRESSES: '' })), client);

    await expect(service.ensureInbound()).rejects.toThrow(/SIP_INBOUND_ALLOWED_ADDRESSES/);
    expect(client.listSipInboundTrunk).not.toHaveBeenCalled();
    expect(client.createSipInboundTrunk).not.toHaveBeenCalled();
  });

  it('en modo local los internos salen de SIP_INBOUND_NUMBERS', async () => {
    const client = inboundClient();
    const service = withClient(new SipService(fakeConfig({ ...env, SIP_INBOUND_NUMBERS: '5000, 5001, 5000', SIP_INBOUND_USERNAME: 'u' })), client);

    await service.ensureInbound();
    expect(client.createSipInboundTrunk).toHaveBeenCalledWith('voicebot-in', ['5000', '5001'], expect.anything());
  });

  it('un cambio de internos en pci re-provisiona en caliente; SIP_INBOUND_NAME cambiado renombra', async () => {
    const client = inboundClient([{ sipTrunkId: 'ST_IN', name: 'voicebot-in' }], [{ sipDispatchRuleId: 'SDR_1', name: 'voicebot-in' }]);
    const config = pciConfig([ext('201')]);
    const service = withClient(new SipService(config), client);
    service.onModuleInit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.updateSipInboundTrunkFields).toHaveBeenCalledTimes(1); // la primera config de pci

    config.apply({ version: 2, settings: { ...env, SIP_INBOUND_ALLOWED_ADDRESSES: '192.168.1.169', SIP_INBOUND_NAME: 'nuevo-in' }, extensions: [ext('201'), ext('202')] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.updateSipInboundTrunkFields).toHaveBeenCalledTimes(2);
    const [, fields] = client.updateSipInboundTrunkFields.mock.calls[1] as unknown as [string, { name: string; numbers: { set: string[] } }];
    expect(fields.name).toBe('nuevo-in');
    expect(fields.numbers.set).toEqual(['201', '202']);
    service.onModuleDestroy();
  });
});

describe('SipService: cambios de config en caliente', () => {
  const change = (previous: Record<string, string> = {}) => ({ first: false, keys: new Set(Object.keys(previous)), previous: (key: string) => previous[key] });

  /** Trunk como lo tiene LiveKit, con cosas que pci no conoce y que nunca se pueden perder. */
  const liveTrunk = () => ({
    sipTrunkId: 'ST_1',
    name: 'voicebot-out',
    address: 'sip.carrier.example',
    numbers: ['1000', '2000'],
    transport: SIPTransport.SIP_TRANSPORT_UDP,
    authUsername: 'usuario',
    authPassword: 'clave-vieja',
    headers: { 'X-Realm': 'carrier' },
    metadata: 'puesto a mano',
  });
  const outboundValues = (extra: Record<string, string> = {}) => ({
    ...env,
    SIP_TRUNK_NUMBER: '1000',
    SIP_TRUNK_USERNAME: 'usuario',
    SIP_TRUNK_PASSWORD: 'clave-vieja',
    SIP_TRUNK_TRANSPORT: 'udp',
    ...extra,
  });
  const outboundClient = (trunk = liveTrunk()) => ({
    listSipOutboundTrunk: jest.fn(async () => [trunk]),
    updateSipOutboundTrunk: jest.fn(),
    updateSipOutboundTrunkFields: jest.fn(),
    createSipOutboundTrunk: jest.fn(),
    deleteSipTrunk: jest.fn(),
  });

  it('la primera config de pci NO toca el trunk saliente (sí el entrante)', async () => {
    const config = fakeConfig({ GLOBALBOT_URL: 'http://pci', GLOBALBOT_SERVICE_TOKEN: 't' });
    const client = {
      ...outboundClient(),
      listSipInboundTrunk: jest.fn(async () => []),
      listSipDispatchRule: jest.fn(async () => []),
    };
    const service = withClient(new SipService(config), client);
    service.onModuleInit();
    config.apply({ version: 1, settings: outboundValues({ SIP_TRUNK_ADDRESS: 'otro.carrier', SIP_INBOUND_ALLOWED_ADDRESSES: '10.0.0.1' }), extensions: [] });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(client.listSipOutboundTrunk).not.toHaveBeenCalled();
    expect(client.updateSipOutboundTrunk).not.toHaveBeenCalled();
    expect(client.updateSipOutboundTrunkFields).not.toHaveBeenCalled();
    expect(client.listSipInboundTrunk).toHaveBeenCalled();

    // Un cambio posterior sí se aplica.
    config.apply({ version: 2, settings: outboundValues({ SIP_TRUNK_ADDRESS: 'otro.carrier', SIP_TRUNK_PASSWORD: 'nueva', SIP_INBOUND_ALLOWED_ADDRESSES: '10.0.0.1' }), extensions: [] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.updateSipOutboundTrunkFields).toHaveBeenCalledWith('ST_1', { authPassword: 'nueva' });
    service.onModuleDestroy();
  });

  it('número nuevo: lo AGREGA campo por campo, sin pisar los que ya tiene', async () => {
    const client = outboundClient();
    const service = withClient(new SipService(fakeConfig(outboundValues({ SIP_TRUNK_NUMBER: '3000' }))), client);

    await service.syncOutbound(change({ SIP_TRUNK_NUMBER: '1000' }));
    expect(client.updateSipOutboundTrunk).not.toHaveBeenCalled();
    const [id, fields] = client.updateSipOutboundTrunkFields.mock.calls[0];
    expect(id).toBe('ST_1');
    expect(Object.keys(fields)).toEqual(['numbers']);
    expect(fields.numbers.add).toEqual(['3000']);
    expect(fields.numbers.set).toEqual([]);
    expect(fields.numbers.remove).toEqual([]);
    expect(fields.numbers.clear).toBe(false);
  });

  it('número que el trunk ya tiene, o que quedó vacío: no toca nada', async () => {
    for (const number of ['2000', '']) {
      const client = outboundClient();
      const service = withClient(new SipService(fakeConfig(outboundValues({ SIP_TRUNK_NUMBER: number }))), client);
      await service.syncOutbound(change({ SIP_TRUNK_NUMBER: '1000' }));
      expect(client.updateSipOutboundTrunkFields).not.toHaveBeenCalled();
      expect(client.updateSipOutboundTrunk).not.toHaveBeenCalled();
    }
  });

  it('usuario o clave: solo esos campos, sin el trunk entero; el log no trae valores', async () => {
    const client = outboundClient();
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const service = withClient(new SipService(fakeConfig(outboundValues({ SIP_TRUNK_PASSWORD: 'secreto-nuevo' }))), client);

    await service.syncOutbound(change({ SIP_TRUNK_PASSWORD: 'clave-vieja' }));
    expect(client.updateSipOutboundTrunkFields).toHaveBeenCalledWith('ST_1', { authPassword: 'secreto-nuevo' });
    expect(client.updateSipOutboundTrunk).not.toHaveBeenCalled();
    const logged = log.mock.calls.map((args) => String(args[0])).join('\n');
    expect(logged).toContain('authPassword');
    expect(logged).not.toContain('secreto-nuevo');
    log.mockRestore();
  });

  it('address: va el trunk entero tal como está en LiveKit, con solo lo que cambió pisado', async () => {
    const client = outboundClient();
    const values = outboundValues({ SIP_TRUNK_ADDRESS: 'nuevo.carrier', SIP_TRUNK_NUMBER: '3000', SIP_TRUNK_USERNAME: 'otro-usuario' });
    const service = withClient(new SipService(fakeConfig(values)), client);

    // Cambiaron address y número; el usuario de pci difiere pero NO cambió: no se toca.
    await service.syncOutbound(change({ SIP_TRUNK_ADDRESS: 'sip.carrier.example', SIP_TRUNK_NUMBER: '1000' }));
    expect(client.updateSipOutboundTrunkFields).not.toHaveBeenCalled();
    expect(client.updateSipOutboundTrunk).toHaveBeenCalledWith('ST_1', {
      ...liveTrunk(),
      address: 'nuevo.carrier',
      numbers: ['1000', '2000', '3000'],
    });
  });

  it('transport solo: trunk entero con el transport nuevo y el address de siempre', async () => {
    const client = outboundClient();
    const service = withClient(new SipService(fakeConfig(outboundValues({ SIP_TRUNK_TRANSPORT: 'tcp' }))), client);

    await service.syncOutbound(change({ SIP_TRUNK_TRANSPORT: 'udp' }));
    expect(client.updateSipOutboundTrunk).toHaveBeenCalledWith('ST_1', { ...liveTrunk(), transport: SIPTransport.SIP_TRANSPORT_TCP });
  });

  it('address que quedó vacío en pci: no lo borra', async () => {
    const values: Record<string, string> = outboundValues();
    delete values.SIP_TRUNK_ADDRESS;
    const client = outboundClient();
    const service = withClient(new SipService(fakeConfig(values)), client);

    await service.syncOutbound(change({ SIP_TRUNK_ADDRESS: 'sip.carrier.example' }));
    expect(client.updateSipOutboundTrunk).not.toHaveBeenCalled();
    expect(client.updateSipOutboundTrunkFields).not.toHaveBeenCalled();
  });

  it('SIP_TRUNK_NAME cambiado: no borra ni crea nada; el trunk viejo queda como está', async () => {
    const client = outboundClient();
    const service = withClient(new SipService(fakeConfig(outboundValues({ SIP_TRUNK_NAME: 'nuevo' }))), client);

    await service.syncOutbound(change({ SIP_TRUNK_NAME: 'voicebot-out' }));
    expect(client.deleteSipTrunk).not.toHaveBeenCalled();
    expect(client.createSipOutboundTrunk).not.toHaveBeenCalled();
    expect(client.updateSipOutboundTrunk).not.toHaveBeenCalled();
    expect(client.updateSipOutboundTrunkFields).not.toHaveBeenCalled();
  });

  it('no crea un trunk saliente que no existía', async () => {
    const client = { ...outboundClient(), listSipOutboundTrunk: jest.fn(async () => []) };
    const service = withClient(new SipService(fakeConfig(outboundValues({ SIP_TRUNK_ADDRESS: 'nuevo.carrier' }))), client);
    await service.syncOutbound(change({ SIP_TRUNK_ADDRESS: 'viejo' }));
    expect(client.updateSipOutboundTrunk).not.toHaveBeenCalled();
    expect(client.createSipOutboundTrunk).not.toHaveBeenCalled();
  });
});
