import { EventEmitter } from 'node:events';
import { AudioFrame, ParticipantKind, RemoteParticipant, RemoteTrack, Room, RoomEvent, TrackKind } from '@livekit/rtc-node';
import { fakeConfig } from '../config/testing';
import { LiveKitService } from '../livekit/livekit.service';
import { ActiveCallsService } from './active-calls.service';
import { BotVoiceService } from './bot-voice.service';
import { ConversationService } from './conversation.service';
import { GreetingService } from './greeting.service';
import { IncomingCallsService, RelayOutput, STT_AGENT_NAME } from './incoming-calls.service';
import { VoiceTurnClient } from './globalbot/voice-turn.client';
import { SipService } from '../sip/sip.service';

/** Room falso de rtc-node: connect/disconnect, participantes y eventos. */
class FakeRoom extends EventEmitter {
  name = '';
  remoteParticipants = new Map<string, RemoteParticipant>();
  connect = jest.fn(async (_url: string, _token: string) => undefined);
  disconnect = jest.fn(async () => undefined);
}

/** El que llama, como lo pone LiveKit: kind SIP y el número llamado en `sip.trunkPhoneNumber`. */
const caller = (called: string, from = '1000', kind = ParticipantKind.SIP) =>
  ({
    kind,
    identity: `sip_${from}`,
    attributes: { 'sip.trunkPhoneNumber': called, 'sip.phoneNumber': from },
    trackPublications: new Map(),
  }) as unknown as RemoteParticipant;

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

const waitFor = async (condition: () => boolean) => {
  for (const until = Date.now() + 2000; !condition() && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 5));
};

function build(env: Record<string, string> = {}) {
  const values: Record<string, string> = {
    GLOBALVOICE_ENABLED: 'true',
    SIP_INBOUND_ENABLED: 'true',
    SIP_INBOUND_NUMBERS: '201, 202',
    SIP_INBOUND_GREET_DELAY_MS: '500',
    ...env,
  };
  const config = fakeConfig(values);
  let listed: string[] = [];
  const livekit = {
    url: 'ws://lk',
    mintBotToken: jest.fn(async (identity: string, room: string) => `${identity}@${room}`),
    rooms: {
      listRooms: jest.fn(async () => listed.map((name) => ({ name }))),
      removeParticipant: jest.fn(async () => undefined),
      deleteRoom: jest.fn(async (_room: string) => undefined),
      // El worker del stt entra al room de escucha apenas se lo despacha.
      listParticipants: jest.fn(async (_room: string) => [{ identity: 'agent-AJ_1', name: STT_AGENT_NAME }] as { identity: string; name: string }[]),
    },
    sip: { transferSipParticipant: jest.fn(async (_room: string, _identity: string, _to: string) => undefined) },
    dispatch: {
      createDispatch: jest.fn(async (room: string, _agent: string) => ({ id: `AD_${room}` })),
      deleteDispatch: jest.fn(async () => undefined),
    },
  };
  let relayFails = false;
  const conversation = { end: jest.fn(), greet: jest.fn(), startCall: jest.fn(), lastSpoken: jest.fn(() => null), dtmf: jest.fn() };
  const busyAudio = { sampleRate: 16000, channels: 1, samples: new Int16Array(160) };
  const greeting = { enabled: true, current: jest.fn(), busy: jest.fn(async () => ({ text: 'ocupado', audio: busyAudio })), literal: jest.fn(async (_text: string) => busyAudio) };
  const voice = {
    close: jest.fn(async () => undefined),
    play: jest.fn(async (_room: string, chunks: AsyncIterable<Int16Array>) => {
      for await (const _ of chunks); // consume el audio como la voz real
      return { interrupted: false, playedSamples: 160 };
    }),
  };
  const active = new ActiveCallsService();
  const turns = { callStarted: jest.fn(), callEnded: jest.fn(), forget: jest.fn() };
  const sip = { bridge: jest.fn(async (_to: string, _room: string, _identity: string, _ringMs: number) => undefined) };

  /** Rooms creados, por el room al que se conectaron (sale del token falso `identity@room`). */
  const rooms = new Map<string, FakeRoom>();
  const relays = new Map<string, RelayOutput & { capture: jest.Mock; close: jest.Mock }>();
  const tracks = new Map<RemoteTrack, AudioFrame[]>();

  class TestService extends IncomingCallsService {
    protected sttJoinTimeoutMs = 30;
    protected sttCheckMs = 5;
    protected createRoom(): Room {
      const room = new FakeRoom();
      room.connect.mockImplementation(async (_url: string, token: string) => {
        room.name = token.split('@')[1];
        rooms.set(room.name, room);
      });
      return room as unknown as Room;
    }
    protected async createRelayOutput(relayRoom: Room): Promise<RelayOutput> {
      if (relayFails) throw new Error('no se pudo publicar');
      const relay = { capture: jest.fn(async () => undefined), close: jest.fn(async () => undefined) };
      relays.set((relayRoom as unknown as FakeRoom).name, relay);
      return relay;
    }
    protected readTrack(track: RemoteTrack): ReadableStreamDefaultReader<AudioFrame> {
      const frames = [...(tracks.get(track) ?? [])];
      return {
        read: async () => (frames.length ? { done: false, value: frames.shift() as AudioFrame } : { done: true, value: undefined }),
        cancel: async () => undefined,
      } as unknown as ReadableStreamDefaultReader<AudioFrame>;
    }
  }

  const service = new TestService(
    config,
    livekit as unknown as LiveKitService,
    conversation as unknown as ConversationService,
    greeting as unknown as GreetingService,
    voice as unknown as BotVoiceService,
    active,
    turns as unknown as VoiceTurnClient,
    sip as unknown as SipService,
  );
  const list = (...names: string[]) => (listed = names);
  /** Lista esos rooms, deja correr el poll y hace entrar al que llama en cada uno. */
  const ring = async (calls: Record<string, RemoteParticipant>) => {
    list(...new Set([...listed, ...Object.keys(calls)]));
    await service.poll();
    await flush();
    for (const [name, participant] of Object.entries(calls)) rooms.get(name)?.emit(RoomEvent.ParticipantConnected, participant);
    await flush();
  };
  const failRelay = () => (relayFails = true);
  return { service, config, livekit, conversation, greeting, voice, active, turns, sip, rooms, relays, tracks, list, ring, failRelay, env: values };
}

describe('IncomingCallsService (N llamadas, contrato §3.5 y §4)', () => {
  it('atiende dos llamadas a la vez: cada una con su room de escucha, su relay y su despacho del stt', async () => {
    const { ring, livekit, active, relays } = build();
    await ring({ 'int-201_aaa': caller('201', '1111'), 'int-202_bbb': caller('202', '2222') });

    expect(livekit.dispatch.createDispatch).toHaveBeenCalledWith('int-201_aaa-escucha', STT_AGENT_NAME);
    expect(livekit.dispatch.createDispatch).toHaveBeenCalledWith('int-202_bbb-escucha', STT_AGENT_NAME);
    expect([...relays.keys()].sort()).toEqual(['int-201_aaa-escucha', 'int-202_bbb-escucha']);
    expect(active.route('int-201_aaa')).toEqual({ listen: 'int-201_aaa-escucha', speak: 'int-201_aaa' });
    expect(active.route('int-202_bbb')).toEqual({ listen: 'int-202_bbb-escucha', speak: 'int-202_bbb' });
    expect(active.get('int-201_aaa')?.extension).toMatchObject({ number: '201' });
    expect(active.sipCount).toBe(2);
  });

  it('solo atiende rooms int-…: ni sus rooms de escucha ni rooms ajenos', async () => {
    const { list, service, rooms } = build();
    list('int-201_aaa-escucha', 'demo', 'llamadas');
    await service.poll();
    await flush();
    expect(rooms.size).toBe(0);
  });

  it('callKey = callId sin . * #: el room de escucha y la routing key salen de ahí; a pci va el callId', async () => {
    const { ring, livekit, active } = build();
    await ring({ 'int-201.x*y#z': caller('201') });

    expect(livekit.dispatch.createDispatch).toHaveBeenCalledWith('int-201_x_y_z-escucha', STT_AGENT_NAME);
    expect(active.get('int-201_x_y_z')).toMatchObject({ callId: 'int-201.x*y#z', route: { listen: 'int-201_x_y_z-escucha', speak: 'int-201.x*y#z' } });
  });

  /** Cortada sin atender (C45): nada de relay, stt, saludo ni registro; el room se borra. */
  const expectRejected = (t: ReturnType<typeof build>, callId: string) => {
    expect(t.active.get(callId)).toBeUndefined();
    expect(t.active.sipCount).toBe(0);
    expect(t.relays.size).toBe(0);
    expect(t.livekit.dispatch.createDispatch).not.toHaveBeenCalled();
    expect(t.conversation.greet).not.toHaveBeenCalled();
    expect(t.livekit.rooms.deleteRoom).toHaveBeenCalledWith(callId);
  };

  it('solo internos habilitados (C45): una llamada a un número no cargado (203) se corta sin atender', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const t = build();
      await t.ring({ 'int-203_ccc': caller('203') });
      jest.advanceTimersByTime(10_000); // ni el saludo demorado
      expectRejected(t, 'int-203_ccc');
    } finally {
      jest.useRealTimers();
    }
  });

  it('un interno deshabilitado en pci también se corta sin atender', async () => {
    const t = build({ GLOBALBOT_URL: 'http://pci' });
    t.config.apply({
      version: 1,
      settings: { LIVEKIT_URL: 'ws://lk', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' },
      extensions: [{ id: 'e1', number: '201', name: 'Mesa', tenantId: 't', flowId: null, enabled: false }],
    });
    await t.ring({ 'int-201_ddd': caller('201') });
    expectRejected(t, 'int-201_ddd');
  });

  it('una llamada cortada sin atender no se vuelve a tomar aunque LiveKit siga listando el room', async () => {
    const t = build();
    await t.ring({ 'int-203_eee': caller('203') });
    await t.service.poll();
    await flush();
    expect(t.rooms.size).toBe(1);
  });

  it('el saludo es por llamada: cortar una antes del saludo no cancela el de la otra', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const { ring, rooms, conversation } = build();
      const first = caller('201', '1111');
      await ring({ 'int-201_aaa': first, 'int-202_bbb': caller('202', '2222') });

      rooms.get('int-201_aaa')?.emit(RoomEvent.ParticipantDisconnected, first);
      await flush();
      jest.advanceTimersByTime(500); // tope SIP_INBOUND_GREET_DELAY_MS: el caller() de prueba nunca pasa a active
      await flush();

      expect(conversation.greet).toHaveBeenCalledTimes(1);
      expect(conversation.greet).toHaveBeenCalledWith({ listen: 'int-202_bbb-escucha', speak: 'int-202_bbb' }, expect.any(Function));
    } finally {
      jest.useRealTimers();
    }
  });

  it('al cortar: cierra la charla y la voz del bot en el acto, borra los dos rooms y la saca de las activas', async () => {
    const { ring, rooms, conversation, voice, livekit, active, relays, service } = build();
    const participant = caller('201');
    await ring({ 'int-201_aaa': participant, 'int-202_bbb': caller('202') });

    rooms.get('int-201_aaa')?.emit(RoomEvent.ParticipantDisconnected, participant);
    await flush();

    expect(conversation.end).toHaveBeenCalledWith('int-201_aaa-escucha');
    expect(voice.close).toHaveBeenCalledWith('int-201_aaa');
    expect(voice.close).not.toHaveBeenCalledWith('int-202_bbb');
    expect(livekit.rooms.deleteRoom).toHaveBeenCalledWith('int-201_aaa-escucha');
    expect(livekit.rooms.deleteRoom).toHaveBeenCalledWith('int-201_aaa');
    expect(relays.get('int-201_aaa-escucha')?.close).toHaveBeenCalled();
    expect(active.get('int-201_aaa')).toBeUndefined();
    expect(active.get('int-202_bbb')).toBeDefined();
    expect(service.activeCount).toBe(1);

    // LiveKit puede seguir listándolo un rato: no se vuelve a atender.
    const created = rooms.size;
    await service.poll();
    await flush();
    expect(rooms.size).toBe(created);
  });

  it('un room que desaparece del listado termina su llamada', async () => {
    const { ring, list, service, active, voice } = build();
    await ring({ 'int-201_aaa': caller('201') });

    list();
    await service.poll();
    await flush();
    expect(active.get('int-201_aaa')).toBeUndefined();
    expect(voice.close).toHaveBeenCalledWith('int-201_aaa');
  });

  it('el audio de cada llamada va solo a su propio room de escucha', async () => {
    const { ring, rooms, relays, tracks } = build();
    const a = caller('201', '1111');
    const b = caller('202', '2222');
    await ring({ 'int-201_aaa': a, 'int-202_bbb': b });

    const frame = { samplesPerChannel: 160 } as AudioFrame;
    const track = { kind: TrackKind.KIND_AUDIO } as unknown as RemoteTrack;
    tracks.set(track, [frame, frame]);
    rooms.get('int-201_aaa')?.emit(RoomEvent.TrackSubscribed, track, { sid: 'TR_1' }, a);
    await flush();

    expect(relays.get('int-201_aaa-escucha')?.capture).toHaveBeenCalledTimes(2);
    expect(relays.get('int-202_bbb-escucha')?.capture).not.toHaveBeenCalled();
  });

  it('ignora participantes que no son SIP (el bot, el navegador)', async () => {
    const { ring, livekit, active } = build();
    await ring({ 'int-201_aaa': caller('201', '1', ParticipantKind.STANDARD) });
    expect(livekit.dispatch.createDispatch).not.toHaveBeenCalled();
    expect(active.list()).toEqual([]);
  });

  it('si no se puede armar el room de escucha, corta la llamada', async () => {
    const { ring, livekit, active, failRelay } = build();
    failRelay();
    await ring({ 'int-201_aaa': caller('201') });
    expect(livekit.rooms.removeParticipant).toHaveBeenCalledWith('int-201_aaa', 'sip_1000');
    expect(livekit.rooms.deleteRoom).toHaveBeenCalledWith('int-201_aaa');
    expect(active.list()).toEqual([]);
  });

  describe('despacho del worker del stt (stt/docs/INTEGRATION.md §8.3)', () => {
    it('si el stt no entra (despacho perdido en un drain), borra el despacho y lo pide de nuevo', async () => {
      const { ring, livekit } = build();
      // Primer despacho: el room de escucha queda vacío. Segundo: entra el worker.
      livekit.rooms.listParticipants.mockImplementation(async () =>
        livekit.dispatch.createDispatch.mock.calls.length >= 2 ? [{ identity: 'agent-AJ_2', name: STT_AGENT_NAME }] : [],
      );
      await ring({ 'int-201_aaa': caller('201') });
      await waitFor(() => livekit.dispatch.createDispatch.mock.calls.length >= 2);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(livekit.dispatch.deleteDispatch).toHaveBeenCalledTimes(1);
      expect(livekit.dispatch.deleteDispatch).toHaveBeenCalledWith('AD_int-201_aaa-escucha', 'int-201_aaa-escucha');
      expect(livekit.dispatch.createDispatch).toHaveBeenCalledTimes(2);
    });

    it('con tope de intentos: si nunca entra, dice el mensaje de ocupado y corta (C46)', async () => {
      const { ring, livekit, active, voice, conversation } = build();
      livekit.rooms.listParticipants.mockResolvedValue([]);
      await ring({ 'int-201_aaa': caller('201') });
      await waitFor(() => livekit.dispatch.deleteDispatch.mock.calls.length >= 3);
      await waitFor(() => livekit.rooms.deleteRoom.mock.calls.length >= 2);
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(livekit.dispatch.createDispatch).toHaveBeenCalledTimes(3);
      expect(livekit.dispatch.deleteDispatch).toHaveBeenCalledTimes(3);
      expect(voice.play).toHaveBeenCalledWith('int-201_aaa', expect.anything(), expect.objectContaining({ sampleRate: 16000 }));
      expect(conversation.end).toHaveBeenCalledWith('int-201_aaa-escucha');
      expect(active.get('int-201_aaa')).toBeUndefined();
      expect(livekit.rooms.deleteRoom).toHaveBeenCalledWith('int-201_aaa');
      expect(livekit.rooms.deleteRoom).toHaveBeenCalledWith('int-201_aaa-escucha');
    });

    it('un error al despachar cuenta como intento; no corta la llamada', async () => {
      const { ring, livekit, active } = build();
      livekit.dispatch.createDispatch.mockRejectedValueOnce(new Error('LiveKit ocupado'));
      await ring({ 'int-201_aaa': caller('201') });
      await waitFor(() => livekit.dispatch.createDispatch.mock.calls.length >= 2);
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(livekit.dispatch.deleteDispatch).not.toHaveBeenCalled();
      expect(active.get('int-201_aaa')).toBeDefined();
    });

    it('si la llamada termina mientras espera al stt, deja de intentar', async () => {
      const { ring, livekit, rooms } = build();
      livekit.rooms.listParticipants.mockResolvedValue([]);
      const participant = caller('201');
      await ring({ 'int-201_aaa': participant });
      rooms.get('int-201_aaa')?.emit(RoomEvent.ParticipantDisconnected, participant);
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(livekit.dispatch.createDispatch).toHaveBeenCalledTimes(1);
      expect(livekit.dispatch.deleteDispatch).not.toHaveBeenCalled();
    });
  });

  describe('tope de llamadas (C46)', () => {
    const four = () => ({ 'int-201_a': caller('201', '1'), 'int-202_b': caller('202', '2'), 'int-201_c': caller('201', '3') });

    it('con tope 3, la 4.ª oye el mensaje de ocupado y se corta; las 3 primeras siguen igual', async () => {
      const t = build({ SIP_INBOUND_GREET_DELAY_MS: '10' });
      await t.ring(four());
      expect(t.active.sipCount).toBe(3);
      t.livekit.dispatch.createDispatch.mockClear();
      t.livekit.rooms.deleteRoom.mockClear();

      await t.ring({ 'int-202_d': caller('202', '4') });
      await waitFor(() => t.livekit.rooms.deleteRoom.mock.calls.length >= 1);

      expect(t.voice.play).toHaveBeenCalledTimes(1);
      expect(t.voice.play).toHaveBeenCalledWith('int-202_d', expect.anything(), expect.objectContaining({ sampleRate: 16000 }));
      expect(t.livekit.dispatch.createDispatch).not.toHaveBeenCalled();
      expect(t.relays.has('int-202_d-escucha')).toBe(false);
      expect(t.active.get('int-202_d')).toBeUndefined();
      expect(t.livekit.rooms.deleteRoom).toHaveBeenCalledWith('int-202_d');
      // Las 3 de antes, intactas.
      expect(t.active.sipCount).toBe(3);
      for (const key of ['int-201_a', 'int-202_b', 'int-201_c']) expect(t.active.get(key)).toBeDefined();
      expect(t.livekit.rooms.deleteRoom).not.toHaveBeenCalledWith('int-201_a');
    });

    it('el tope se lee en caliente: bajarlo a 1 aplica a la siguiente, subirlo vuelve a dejar entrar', async () => {
      const t = build({ GLOBALBOT_URL: 'http://pci', SIP_INBOUND_GREET_DELAY_MS: '10' });
      const settings = { LIVEKIT_URL: 'ws://lk', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's', GLOBALVOICE_ENABLED: 'true', SIP_INBOUND_ENABLED: 'true', SIP_INBOUND_GREET_DELAY_MS: '10', MINIMAX_API_KEY: 'm', MINIMAX_TTS_VOICE_ID: 'v' };
      const extensions = ['201', '202'].map((number) => ({ id: number, number, name: number, tenantId: 't', flowId: null, enabled: true }));
      t.config.apply({ version: 1, settings: { ...settings, GLOBALVOICE_MAX_CALLS: '1' }, extensions });
      await t.ring({ 'int-201_a': caller('201') });
      await t.ring({ 'int-202_b': caller('202') });
      await waitFor(() => t.livekit.rooms.deleteRoom.mock.calls.length >= 1);
      expect(t.active.sipCount).toBe(1);
      expect(t.voice.play).toHaveBeenCalledWith('int-202_b', expect.anything(), expect.anything());

      t.config.apply({ version: 2, settings: { ...settings, GLOBALVOICE_MAX_CALLS: '2' }, extensions });
      await t.ring({ 'int-202_c': caller('202') });
      expect(t.active.sipCount).toBe(2);
      expect(t.voice.play).toHaveBeenCalledTimes(1);
    });

    it('una llamada que recibe el ocupado no ocupa lugar: al cortar una atendida, la siguiente entra', async () => {
      const t = build({ GLOBALVOICE_MAX_CALLS: '1', SIP_INBOUND_GREET_DELAY_MS: '10' });
      const first = caller('201');
      await t.ring({ 'int-201_a': first });
      await t.ring({ 'int-202_b': caller('202') });
      await waitFor(() => t.livekit.rooms.deleteRoom.mock.calls.length >= 1);

      t.rooms.get('int-201_a')?.emit(RoomEvent.ParticipantDisconnected, first);
      await flush();
      await t.ring({ 'int-202_c': caller('202') });
      expect(t.active.get('int-202_c')).toBeDefined();
      expect(t.active.sipCount).toBe(1);
    });

    it('un GLOBALVOICE_MAX_CALLS inválido vale 3', async () => {
      const t = build({ GLOBALVOICE_MAX_CALLS: 'cero', SIP_INBOUND_GREET_DELAY_MS: '10' });
      await t.ring(four());
      expect(t.active.sipCount).toBe(3);
      expect(t.voice.play).not.toHaveBeenCalled();
    });
  });

  describe('con pci: canal de voz (contrato §5, H3)', () => {
    const pciBuild = (env: Record<string, string> = {}, extraSettings: Record<string, string> = {}) => {
      const t = build({ GLOBALBOT_URL: 'http://pci', SIP_INBOUND_GREET_DELAY_MS: '10', ...env });
      const settings = { LIVEKIT_URL: 'ws://lk', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's', GLOBALVOICE_ENABLED: 'true', SIP_INBOUND_ENABLED: 'true', SIP_INBOUND_GREET_DELAY_MS: '10', MINIMAX_API_KEY: 'm', MINIMAX_TTS_VOICE_ID: 'v', ...extraSettings };
      const extensions = ['201', '202'].map((number) => ({ id: number, number, name: number, tenantId: 't', flowId: null, enabled: true }));
      t.config.apply({ version: 1, settings, extensions });
      return t;
    };
    /** El control que recibió la charla al arrancar la llamada (hangup / transfer). */
    const controlOf = (t: ReturnType<typeof build>) =>
      t.conversation.startCall.mock.calls[0][3] as { hangup(reason: string): void; transfer(extension: string, via?: 'refer' | 'bridge'): Promise<boolean> };

    it('en lugar del saludo local manda start al atender, sin esperar SIP_INBOUND_GREET_DELAY_MS', async () => {
      const t = pciBuild();
      const before = Date.now();
      await t.ring({ 'int-201_a': caller('201', '1555') });
      expect(t.conversation.startCall).toHaveBeenCalledTimes(1); // ya, no tras la espera

      expect(t.conversation.greet).not.toHaveBeenCalled();
      expect(t.conversation.startCall).toHaveBeenCalledWith(
        { listen: 'int-201_a-escucha', speak: 'int-201_a' },
        'int-201_a',
        { extension: '201', calledNumber: '201', callerNumber: '1555', direction: 'inbound' },
        expect.anything(),
        expect.any(Date),
        expect.any(Promise),
      );
      // El primer audio espera a que LiveKit atienda (C62): va como promesa, el start ya salió.
      const startedAt = (t.conversation.startCall.mock.calls[0] as unknown[])[4] as Date;
      expect(startedAt.getTime()).toBeGreaterThanOrEqual(before);
      expect((t.conversation.startCall.mock.calls[0] as unknown[])[5]).toBeInstanceOf(Promise);
    });

    describe('primer audio cuando LiveKit atiende (C62)', () => {
      const answeredAfter = async (t: ReturnType<typeof pciBuild>) => {
        await waitFor(() => t.conversation.startCall.mock.calls.length > 0);
        const ready = (t.conversation.startCall.mock.calls[0] as unknown[])[5] as Promise<void>;
        const state = { done: false, at: 0 };
        void ready.then(() => Object.assign(state, { done: true, at: Date.now() }));
        return state;
      };
      const withStatus = (status: string) => {
        const participant = caller('201', '1555');
        (participant.attributes as Record<string, string>)['sip.callStatus'] = status;
        return participant;
      };

      it('entra sonando (ringing): espera active y después el margen', async () => {
        const t = pciBuild({}, { SIP_INBOUND_GREET_DELAY_MS: '5000', GLOBALVOICE_ANSWER_MARGIN_MS: '40' });
        const participant = withStatus('ringing');
        await t.ring({ 'int-201_a': participant });
        const state = await answeredAfter(t);
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(state.done).toBe(false); // sigue sonando: nada de audio

        const activeAt = Date.now();
        t.rooms.get('int-201_a')?.emit(RoomEvent.ParticipantAttributesChanged, { 'sip.callStatus': 'active' }, participant);
        await waitFor(() => state.done);
        expect(state.at - activeAt).toBeGreaterThanOrEqual(35);
        expect(state.at - activeAt).toBeLessThan(1000);
      });

      it('si ya entra atendido (active), solo el margen', async () => {
        const t = pciBuild({}, { SIP_INBOUND_GREET_DELAY_MS: '5000', GLOBALVOICE_ANSWER_MARGIN_MS: '40' });
        const before = Date.now();
        await t.ring({ 'int-201_a': withStatus('active') });
        const state = await answeredAfter(t);
        await waitFor(() => state.done);
        expect(state.at - before).toBeGreaterThanOrEqual(35);
        expect(state.at - before).toBeLessThan(1000);
      });

      it('si active nunca llega, habla igual al tope SIP_INBOUND_GREET_DELAY_MS', async () => {
        const t = pciBuild({}, { SIP_INBOUND_GREET_DELAY_MS: '150', GLOBALVOICE_ANSWER_MARGIN_MS: '40' });
        const before = Date.now();
        await t.ring({ 'int-201_a': withStatus('ringing') });
        const state = await answeredAfter(t);
        await waitFor(() => state.done);
        expect(state.at - before).toBeGreaterThanOrEqual(140);
      });

      it('el cambio de atributos de otro participante no cuenta', async () => {
        const t = pciBuild({}, { SIP_INBOUND_GREET_DELAY_MS: '5000', GLOBALVOICE_ANSWER_MARGIN_MS: '10' });
        await t.ring({ 'int-201_a': withStatus('ringing') });
        const state = await answeredAfter(t);
        t.rooms.get('int-201_a')?.emit(RoomEvent.ParticipantAttributesChanged, { 'sip.callStatus': 'active' }, { identity: 'otro' });
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(state.done).toBe(false);
      });
    });

    it('si corta el que llama: call.ended hangup con lo último oído, antes de cerrar la charla', async () => {
      const t = pciBuild();
      const participant = caller('201');
      await t.ring({ 'int-201_a': participant });
      await waitFor(() => t.conversation.startCall.mock.calls.length > 0);
      const spoken = { turnId: 't1', heardText: 'Hola.', interrupted: false };
      t.conversation.lastSpoken.mockReturnValue(spoken as never);

      t.rooms.get('int-201_a')?.emit(RoomEvent.ParticipantDisconnected, participant);
      await flush();
      expect(t.turns.callEnded).toHaveBeenCalledWith('int-201_a', 'hangup', spoken);
      expect(t.turns.callEnded.mock.invocationCallOrder[0]).toBeLessThan(t.conversation.end.mock.invocationCallOrder.at(-1)!);
      expect(t.turns.forget).toHaveBeenCalledWith('int-201_a');
    });

    it('hangup de pci: corta, borra los rooms y avisa bot_hangup', async () => {
      const t = pciBuild();
      await t.ring({ 'int-201_a': caller('201') });
      await waitFor(() => t.conversation.startCall.mock.calls.length > 0);

      controlOf(t).hangup('bot_hangup');
      await flush();
      expect(t.turns.callEnded).toHaveBeenCalledWith('int-201_a', 'bot_hangup', null);
      expect(t.livekit.rooms.deleteRoom).toHaveBeenCalledWith('int-201_a');
      expect(t.active.sipCount).toBe(0);
    });

    it('transfer de pci: REFER al interno con el identity del que llama y call.ended transfer', async () => {
      const t = pciBuild();
      await t.ring({ 'int-201_a': caller('201', '1555') });
      await waitFor(() => t.conversation.startCall.mock.calls.length > 0);

      await expect(controlOf(t).transfer('305', 'refer')).resolves.toBe(true);
      await flush();
      expect(t.livekit.sip.transferSipParticipant).toHaveBeenCalledWith('int-201_a', 'sip_1555', 'tel:305');
      expect(t.turns.callEnded).toHaveBeenCalledWith('int-201_a', 'transfer', null);
    });

    it('si el REFER falla, la llamada sigue y devuelve false', async () => {
      const t = pciBuild();
      t.livekit.sip.transferSipParticipant.mockRejectedValueOnce(new Error('SIP 405'));
      await t.ring({ 'int-201_a': caller('201') });
      await waitFor(() => t.conversation.startCall.mock.calls.length > 0);

      await expect(controlOf(t).transfer('305', 'refer')).resolves.toBe(false);
      expect(t.active.sipCount).toBe(1);
      expect(t.turns.callEnded).not.toHaveBeenCalled();
    });

    describe('transferencia por puente (C71)', () => {
      const bridgeLeg = () => caller('', 'ext', ParticipantKind.SIP);
      const setup = async (env: Record<string, string> = {}) => {
        const t = pciBuild({}, env);
        const participant = caller('201', '1555');
        await t.ring({ 'int-201_a': participant });
        await waitFor(() => t.conversation.startCall.mock.calls.length > 0);
        const room = t.rooms.get('int-201_a')!;
        room.remoteParticipants.set(participant.identity, participant);
        return { t, participant, room };
      };

      it('atiende: llama por el trunk de /calls, salen bot y relay, el room queda y va call.ended transfer', async () => {
        const { t, participant, room } = await setup({ GLOBALVOICE_TRANSFER_RING_MS: '20000' });
        t.sip.bridge.mockImplementationOnce(async (_to, _room, identity) => {
          const leg = { ...bridgeLeg(), identity } as unknown as RemoteParticipant;
          room.remoteParticipants.set(identity, leg);
          room.emit(RoomEvent.ParticipantConnected, leg); // no es una llamada nueva ni se reenvía al stt
        });

        await expect(controlOf(t).transfer('tel:+5491112345678', 'bridge')).resolves.toBe(true);
        await flush();
        expect(t.sip.bridge).toHaveBeenCalledWith('+5491112345678', 'int-201_a', 'bridge-int-201_a', 20000);
        expect(t.turns.callEnded).toHaveBeenCalledWith('int-201_a', 'transfer', null);
        expect(t.voice.close).toHaveBeenCalledWith('int-201_a');
        expect(t.relays.get('int-201_a-escucha')?.close).toHaveBeenCalled();
        expect(t.livekit.rooms.deleteRoom).toHaveBeenCalledWith('int-201_a-escucha');
        expect(t.livekit.rooms.deleteRoom).not.toHaveBeenCalledWith('int-201_a');
        expect(room.disconnect).not.toHaveBeenCalled();
        expect(t.active.sipCount).toBe(0);
        expect(t.service.activeCount).toBe(0); // no cuenta para GLOBALVOICE_MAX_CALLS

        // El poll no lo reatiende; cuando corta una punta se borra el room.
        await t.service.poll();
        await flush();
        expect(t.conversation.startCall).toHaveBeenCalledTimes(1);
        room.emit(RoomEvent.ParticipantDisconnected, participant);
        await flush();
        expect(t.livekit.rooms.deleteRoom).toHaveBeenCalledWith('int-201_a');
        expect(room.disconnect).toHaveBeenCalled();
      });

      it('no atiende o rechaza: false, la llamada sigue (la charla dice el failText) y la pata se saca', async () => {
        const { t, room } = await setup();
        t.sip.bridge.mockImplementationOnce(async (_to, _room, identity) => {
          room.emit(RoomEvent.ParticipantDisconnected, { ...bridgeLeg(), identity }); // la pata sale: no es el que llama
          throw new Error('no answer');
        });
        await expect(controlOf(t).transfer('+5491112345678', 'bridge')).resolves.toBe(false);
        expect(t.livekit.rooms.removeParticipant).toHaveBeenCalledWith('int-201_a', 'bridge-int-201_a');
        expect(t.active.sipCount).toBe(1);
        expect(t.turns.callEnded).not.toHaveBeenCalled();
      });

      it('una URI sip: no se puede discar por el trunk: false sin llamar', async () => {
        const { t } = await setup();
        await expect(controlOf(t).transfer('sip:305@central', 'bridge')).resolves.toBe(false);
        expect(t.sip.bridge).not.toHaveBeenCalled();
      });

      it('si el que llama corta mientras suena: call.ended hangup, no transfer', async () => {
        const { t, participant, room } = await setup();
        t.sip.bridge.mockImplementationOnce(async () => {
          room.emit(RoomEvent.ParticipantDisconnected, participant);
          await flush();
        });
        await expect(controlOf(t).transfer('+5491112345678', 'bridge')).resolves.toBe(false);
        expect(t.turns.callEnded).toHaveBeenCalledWith('int-201_a', 'hangup', null);
        expect(t.livekit.rooms.deleteRoom).toHaveBeenCalledWith('int-201_a');
      });
    });

    it('teclas (C57): las del que llama van a la charla de su llamada; las de otro participante o inválidas no', async () => {
      const t = pciBuild();
      const participant = caller('201', '1555');
      await t.ring({ 'int-201_a': participant });
      await waitFor(() => t.conversation.startCall.mock.calls.length > 0);
      const room = t.rooms.get('int-201_a')!;

      room.emit(RoomEvent.DtmfReceived, 1, '1', participant);
      room.emit(RoomEvent.DtmfReceived, 11, '#', participant);
      room.emit(RoomEvent.DtmfReceived, 12, 'A', participant);
      room.emit(RoomEvent.DtmfReceived, 2, '2', caller('201', '9999'));
      expect(t.conversation.dtmf.mock.calls).toEqual([
        [{ listen: 'int-201_a-escucha', speak: 'int-201_a' }, '1'],
        [{ listen: 'int-201_a-escucha', speak: 'int-201_a' }, '#'],
      ]);

      room.emit(RoomEvent.ParticipantDisconnected, participant);
      await flush();
      room.emit(RoomEvent.DtmfReceived, 3, '3', participant);
      expect(t.conversation.dtmf).toHaveBeenCalledTimes(2);
    });

    describe('llamada que ya estaba abierta al arrancar (C59)', () => {
      const ringRoom = async (t: ReturnType<typeof pciBuild>, name: string, createdAgoMs: number) => {
        t.livekit.rooms.listRooms.mockResolvedValue([{ name, creationTimeMs: BigInt(Date.now() - createdAgoMs) }] as never);
        await t.service.poll();
        await flush();
        t.rooms.get(name)?.emit(RoomEvent.ParticipantConnected, caller('201', '1555'));
        await flush();
      };

      it('no la reatiende: aviso de pci caído, corte y call.ended error, sin start, call.started, stt ni relay', async () => {
        const t = pciBuild({ GLOBALVOICE_GLOBALBOT_DOWN_TEXT: 'No podemos atenderte.' });
        await ringRoom(t, 'int-201_viejo', 60_000);
        await waitFor(() => t.livekit.rooms.deleteRoom.mock.calls.some(([room]) => room === 'int-201_viejo'));

        expect(t.greeting.literal).toHaveBeenCalledWith('No podemos atenderte.');
        expect(t.voice.play).toHaveBeenCalledWith('int-201_viejo', expect.anything(), expect.anything());
        expect(t.turns.callEnded).toHaveBeenCalledWith('int-201_viejo', 'error', null);
        expect(t.turns.callEnded).toHaveBeenCalledTimes(1);
        expect(t.turns.callStarted).not.toHaveBeenCalled();
        expect(t.conversation.startCall).not.toHaveBeenCalled();
        expect(t.livekit.dispatch.createDispatch).not.toHaveBeenCalled();
        expect(t.relays.size).toBe(0);
        expect(t.active.sipCount).toBe(0);
      });

      it('un room creado después del arranque (o sin fecha) se atiende como siempre', async () => {
        const t = pciBuild();
        await ringRoom(t, 'int-201_nuevo', -500);
        await waitFor(() => t.conversation.startCall.mock.calls.length > 0);
        expect(t.greeting.literal).not.toHaveBeenCalled();
        expect(t.turns.callEnded).not.toHaveBeenCalled();
      });
    });

    describe('salientes con flujo (C63)', () => {
      const remote = (identity = 'sip-out-a') =>
        ({
          kind: ParticipantKind.SIP,
          identity,
          attributes: { 'sip.callStatus': 'active', 'sip.phoneNumber': '1155550001' },
          trackPublications: new Map(),
        }) as unknown as RemoteParticipant;
      const adopt = async (t: ReturnType<typeof pciBuild>) => {
        const adopting = t.service.adoptOutbound('out-a', '1155550001', 'sip-out-a');
        await flush();
        t.rooms.get('out-a')?.emit(RoomEvent.ParticipantConnected, remote());
        await adopting;
        await waitFor(() => t.conversation.startCall.mock.calls.length > 0);
      };

      it('entra al circuito de turnos: start outbound sin interno, el remoto en calledNumber y su room de escucha', async () => {
        const t = pciBuild({}, { SIP_TRUNK_NUMBER: '1000' });
        await adopt(t);

        expect(t.conversation.startCall).toHaveBeenCalledWith(
          { listen: 'out-a-escucha', speak: 'out-a' },
          'out-a',
          { extension: null, calledNumber: '1155550001', callerNumber: '1000', direction: 'outbound' },
          expect.anything(),
          expect.any(Date),
          expect.any(Promise),
        );
        expect(t.active.get('out-a')).toMatchObject({ callId: 'out-a', route: { listen: 'out-a-escucha', speak: 'out-a' }, calledNumber: '1155550001' });
        expect(t.livekit.dispatch.createDispatch).toHaveBeenCalledWith('out-a-escucha', STT_AGENT_NAME);
        expect(t.service.has('out-a')).toBe(true);

        // El listado de rooms int-* no la ve, y no por eso la termina.
        t.list('int-201_otro');
        await t.service.poll();
        await flush();
        expect(t.service.has('out-a')).toBe(true);
      });

      it('solo toma al participante SIP que se discó', async () => {
        const t = pciBuild();
        const adopting = t.service.adoptOutbound('out-a', '1155550001', 'sip-out-a');
        await flush();
        t.rooms.get('out-a')?.emit(RoomEvent.ParticipantConnected, remote('sip-otro'));
        await adopting;
        await flush();
        expect(t.conversation.startCall).not.toHaveBeenCalled();
      });

      it('call.hangup de pci: call.ended bot_hangup y se borran los rooms', async () => {
        const t = pciBuild();
        await adopt(t);
        await expect(t.service.hangup('out-a')).resolves.toBe(true);
        expect(t.turns.callEnded).toHaveBeenCalledWith('out-a', 'bot_hangup', null);
        expect(t.livekit.rooms.deleteRoom).toHaveBeenCalledWith('out-a');
        expect(t.service.has('out-a')).toBe(false);
        await expect(t.service.hangup('out-a')).resolves.toBe(false);
      });

      it('una saliente que se está discando ocupa lugar del tope: la entrante oye el ocupado', async () => {
        const t = pciBuild({}, { GLOBALVOICE_MAX_CALLS: '1' });
        expect(t.service.reserveOutbound('out-a')).toBe(true);
        expect(t.service.reserveOutbound('out-b')).toBe(false);

        await t.ring({ 'int-201_a': caller('201') });
        await waitFor(() => t.livekit.rooms.deleteRoom.mock.calls.some(([room]) => room === 'int-201_a'));
        expect(t.conversation.startCall).not.toHaveBeenCalled();

        t.service.releaseOutbound('out-a');
        expect(t.service.reserveOutbound('out-b')).toBe(true);
      });
    });

    it('una llamada que recibe el ocupado no se reporta a pci (ni start ni call.ended)', async () => {
      const t = pciBuild();
      t.config.apply({ version: 2, settings: { LIVEKIT_URL: 'ws://lk', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's', GLOBALVOICE_ENABLED: 'true', SIP_INBOUND_ENABLED: 'true', SIP_INBOUND_GREET_DELAY_MS: '10', MINIMAX_API_KEY: 'm', MINIMAX_TTS_VOICE_ID: 'v', GLOBALVOICE_MAX_CALLS: '1' }, extensions: ['201', '202'].map((number) => ({ id: number, number, name: number, tenantId: 't', flowId: null, enabled: true })) });
      await t.ring({ 'int-201_a': caller('201') });
      await t.ring({ 'int-202_b': caller('202') });
      await waitFor(() => t.livekit.rooms.deleteRoom.mock.calls.some(([room]) => room === 'int-202_b'));
      expect(t.conversation.startCall.mock.calls.every(([, callId]) => callId !== 'int-202_b')).toBe(true);
      expect(t.turns.callEnded).not.toHaveBeenCalledWith('int-202_b', expect.anything(), expect.anything());
    });
  });

  it('una clave `reconecta` (o apagar) corta todas las llamadas', async () => {
    const { service, ring, config, active, voice } = build({ GLOBALBOT_URL: 'http://pci' });
    const settings = { LIVEKIT_URL: 'ws://lk', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's', GLOBALVOICE_ENABLED: 'true', SIP_INBOUND_ENABLED: 'true', MINIMAX_API_KEY: 'm', MINIMAX_TTS_VOICE_ID: 'v' };
    const extensions = ['201', '202'].map((number) => ({ id: number, number, name: number, tenantId: 't', flowId: null, enabled: true }));
    config.apply({ version: 1, settings, extensions });
    service.onModuleInit();
    await flush();
    await ring({ 'int-201_aaa': caller('201'), 'int-202_bbb': caller('202') });
    expect(active.sipCount).toBe(2);

    config.apply({ version: 2, settings: { ...settings, SIP_INBOUND_ENABLED: 'false' }, extensions });
    await flush();
    expect(active.sipCount).toBe(0);
    expect(voice.close).toHaveBeenCalledTimes(2);
    await service.onModuleDestroy();
  });
});
