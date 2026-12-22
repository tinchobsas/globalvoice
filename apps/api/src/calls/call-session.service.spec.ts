import { EventEmitter } from 'node:events';
import { fakeConfig } from '../config/testing';
import { Room, RoomEvent } from '@livekit/rtc-node';
import { LiveKitService } from '../livekit/livekit.service';
import { DialResult, SipService } from '../sip/sip.service';
import { AudioLoaderService } from './audio-loader.service';
import { CallSessionService } from './call-session.service';
import { PhoneRotationService } from './phone-rotation.service';

const config = fakeConfig();

const rooms = {
  listParticipants: jest.fn(async () => [
    { identity: 'sip-1', kind: 3 }, // ParticipantInfo_Kind.SIP
    { identity: 'sip-2', kind: 3 },
    { identity: 'bot-9', kind: 0 }, // STANDARD: no se toca
  ]),
  removeParticipant: jest.fn(async () => undefined),
};

const livekit = {
  url: 'ws://localhost:7880',
  room: 'demo',
  mintBotToken: async () => 'jwt-de-prueba',
  rooms,
} as unknown as LiveKitService;

/** Room falso: solo necesitamos connect/disconnect y los eventos. */
class FakeRoom extends EventEmitter {
  connect = jest.fn(async () => undefined);
  disconnect = jest.fn(async () => undefined);
}

const audioPath = './audio/prompt.wav';

function buildSession(dial: DialResult, onPlay?: (room: FakeRoom) => void) {
  const room = new FakeRoom();
  const sip = { dial: jest.fn(async () => dial) } as unknown as SipService;
  const load = jest.fn(async () => ({ sampleRate: 16000, channels: 1, samples: new Int16Array(160) }));
  const audioLoader = { load } as unknown as AudioLoaderService;

  class TestSession extends CallSessionService {
    protected createRoom(): Room {
      return room as unknown as Room;
    }

    protected async publishPrompt() {
      return {
        play: async () => {
          onPlay?.(room); // simula que marcan mientras suena el prompt
        },
        close: async () => undefined,
      };
    }
  }

  return {
    room,
    sip,
    load,
    session: new TestSession(config, livekit, sip, audioLoader, new PhoneRotationService()),
  };
}

const answered: DialResult = { answered: true, room: 'demo', identity: 'sip-1', sipCallId: 'CALL_1' };

describe('CallSessionService', () => {
  it('resuelve con la tecla marcada', async () => {
    const { room, session } = buildSession(answered);
    const result = session.run({ to: '+5491122334455', audioPath, digitTimeoutMs: 500 });
    setTimeout(() => room.emit(RoomEvent.DtmfReceived, 1, '1'), 10);

    await expect(result).resolves.toMatchObject({ outcome: 'digit', digit: '1', answered: true });
    expect(room.disconnect).toHaveBeenCalled();
  });

  it('acepta la tecla marcada durante el audio (barge-in)', async () => {
    const { session } = buildSession(answered, (room) => room.emit(RoomEvent.DtmfReceived, 2, '2'));

    await expect(session.run({ to: '+549', audioPath, digitTimeoutMs: 5_000 })).resolves.toMatchObject({
      outcome: 'digit',
      digit: '2',
    });
  });

  it('ignora teclas que no están en la lista', async () => {
    const { room, session } = buildSession(answered);
    const result = session.run({ to: '+549', audioPath, digits: ['1', '2'], digitTimeoutMs: 150 });
    setTimeout(() => room.emit(RoomEvent.DtmfReceived, 9, '9'), 10);

    await expect(result).resolves.toMatchObject({ outcome: 'no-digit', answered: true, digit: null });
  });

  it('digit viaja como null (no ausente) en todos los finales sin tecla', async () => {
    const noAnswer: DialResult = { answered: false, room: 'demo', identity: 'sip-3', reason: 'timeout' };
    const sinTecla = await buildSession(answered).session.run({ to: '+549', audioPath, digitTimeoutMs: 50 });
    const sinAtender = await buildSession(noAnswer).session.run({ to: '+549', audioPath });

    for (const result of [sinTecla, sinAtender]) {
      expect(result.digit).toBeNull();
      expect('digit' in result).toBe(true);
      expect(JSON.parse(JSON.stringify(result))).toHaveProperty('digit', null);
    }
  });

  it('corta cuando el otro lado cuelga', async () => {
    const { room, session } = buildSession(answered);
    const result = session.run({ to: '+549', audioPath, digitTimeoutMs: 5_000 });
    setTimeout(() => room.emit(RoomEvent.ParticipantDisconnected, {}), 10);

    await expect(result).resolves.toMatchObject({ outcome: 'hangup', answered: true });
  });

  it('no reproduce nada si no atienden', async () => {
    const noAnswer: DialResult = { answered: false, room: 'demo', identity: 'sip-2', reason: 'timeout' };
    const { session, sip } = buildSession(noAnswer);

    await expect(session.run({ to: '+549', audioPath })).resolves.toMatchObject({
      outcome: 'no-answer',
      answered: false,
      reason: 'timeout',
    });
    expect(sip.dial).toHaveBeenCalledWith('+549', undefined, 'demo');
  });

  it('el audioPath del request le gana a CALL_AUDIO_URL del .env', async () => {
    const env = { CALL_AUDIO_URL: 'https://vencida/prompt.mp3' } as Record<string, string>;
    const configConUrl = fakeConfig(env);
    const room = new FakeRoom();
    const sip = { dial: jest.fn(async () => answered) } as unknown as SipService;
    const load = jest.fn(async () => ({ sampleRate: 16000, channels: 1, samples: new Int16Array(160) }));

    class TestSession extends CallSessionService {
      protected createRoom(): Room {
        return room as unknown as Room;
      }
      protected async publishPrompt() {
        return { play: async () => undefined, close: async () => undefined };
      }
    }

    const session = new TestSession(
      configConUrl,
      livekit,
      sip,
      { load } as unknown as AudioLoaderService,
      new PhoneRotationService(),
    );
    await session.run({ to: '+549', audioPath: './audio/prompt.wav', digitTimeoutMs: 50 });

    expect(load).toHaveBeenCalledWith({ path: './audio/prompt.wav' });
  });

  it('la URL del request le gana al archivo por defecto', async () => {
    const { session, load } = buildSession(answered);
    const url = 'https://ejemplo/prompt.mp3';

    await session.run({ to: '+549', audioUrl: url, audioPath, digitTimeoutMs: 50 });

    expect(load).toHaveBeenCalledWith({ url });
  });

  it('con una lista, cada pasada disca el siguiente', async () => {
    const { session, sip } = buildSession(answered);
    const lista = '111,222,333';

    const primera = await session.run({ to: lista, audioPath, digitTimeoutMs: 20 });
    const segunda = await session.run({ to: lista, audioPath, digitTimeoutMs: 20 });
    const tercera = await session.run({ to: lista, audioPath, digitTimeoutMs: 20 });
    const cuarta = await session.run({ to: lista, audioPath, digitTimeoutMs: 20 });

    expect([primera.to, segunda.to, tercera.to, cuarta.to]).toEqual(['111', '222', '333', '111']);
    expect(primera).toMatchObject({ toIndex: 0, toCount: 3 });
    expect(segunda).toMatchObject({ toIndex: 1, toCount: 3 });
    expect(cuarta).toMatchObject({ toIndex: 0, toCount: 3 });
    expect((sip.dial as jest.Mock).mock.calls.map((c) => c[0])).toEqual(['111', '222', '333', '111']);
  });

  it('marca el último intento, después responde exhausted sin discar y luego vuelve a discar', async () => {
    const { session, sip } = buildSession(answered);
    const to = '111,222';
    const opts = { audioPath, digitTimeoutMs: 20, maxRounds: 1 };

    // maxRounds 1 sobre 2 números = 2 intentos: el segundo es el último.
    const primero = await session.run({ to, ...opts });
    const segundo = await session.run({ to, ...opts });
    expect(primero).toMatchObject({ to: '111', lastAttempt: false });
    expect(segundo).toMatchObject({ to: '222', lastAttempt: true, round: 1, maxRounds: 1 });

    // El request siguiente corta el loop del cliente: exhausted, sin discar.
    const agotado = await session.run({ to, ...opts });
    expect(agotado).toMatchObject({ outcome: 'exhausted', answered: false, lastAttempt: true });
    expect(sip.dial).toHaveBeenCalledTimes(2);

    // El próximo evento con la misma lista es una campaña nueva: disca de verdad.
    const nuevoEvento = await session.run({ to, ...opts });
    expect(nuevoEvento).toMatchObject({ to: '111', round: 1, lastAttempt: false });
    expect(nuevoEvento.outcome).not.toBe('exhausted');
    expect(sip.dial).toHaveBeenCalledTimes(3);
  });

  it('si alguien marca, la campaña termina y el evento siguiente arranca en el primero', async () => {
    let marcar = false;
    const { session, sip } = buildSession(answered, (room) => {
      if (marcar) room.emit(RoomEvent.DtmfReceived, 1, '1');
    });
    const to = '111,222,333';
    const opts = { audioPath, digitTimeoutMs: 20 };

    await session.run({ to, ...opts }); // 111, no marca
    marcar = true;
    const atendio = await session.run({ to, ...opts }); // 222 marca 1
    expect(atendio).toMatchObject({ to: '222', outcome: 'digit', digit: '1', lastAttempt: true });

    marcar = false;
    const nuevoEvento = await session.run({ to, ...opts });
    expect(nuevoEvento).toMatchObject({ to: '111', round: 1, toIndex: 0, lastAttempt: false });
    expect((sip.dial as jest.Mock).mock.calls.map((c) => c[0])).toEqual(['111', '222', '111']);
  });

  it('resetRotation corta una campaña a mitad de camino', async () => {
    const { session } = buildSession(answered);
    const to = '111,222,333';
    const opts = { audioPath, digitTimeoutMs: 20 };

    await session.run({ to, ...opts }); // 111
    await session.run({ to, ...opts }); // 222
    const reiniciada = await session.run({ to, ...opts, resetRotation: true });

    expect(reiniciada).toMatchObject({ to: '111', round: 1, toIndex: 0 });
  });

  it('un número solo se comporta como siempre', async () => {
    const { session } = buildSession(answered);

    const primera = await session.run({ to: '1158855098', audioPath, digitTimeoutMs: 20 });
    const segunda = await session.run({ to: '1158855098', audioPath, digitTimeoutMs: 20 });

    expect([primera.to, segunda.to]).toEqual(['1158855098', '1158855098']);
    expect(primera).toMatchObject({ toIndex: 0, toCount: 1 });
  });

  it('POSTea el resultado al callbackUrl con la tecla marcada', async () => {
    const fetchMock = jest.fn(async () => ({ ok: true, status: 200 }) as Response);
    global.fetch = fetchMock as unknown as typeof fetch;

    const { room, session } = buildSession(answered);
    const result = session.run({
      to: '+549',
      audioPath,
      digitTimeoutMs: 500,
      callbackUrl: 'https://n8n.local/webhook/abc',
    });
    setTimeout(() => room.emit(RoomEvent.DtmfReceived, 1, '1'), 10);

    await expect(result).resolves.toMatchObject({ digit: '1', callbackStatus: 200 });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://n8n.local/webhook/abc');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toMatchObject({
      outcome: 'digit',
      digit: '1',
      to: '+549',
      answered: true,
    });
  });

  it('si el webhook falla, la llamada igual devuelve su resultado', async () => {
    global.fetch = jest.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;

    const { room, session } = buildSession(answered);
    const result = session.run({ to: '+549', audioPath, digitTimeoutMs: 500, callbackUrl: 'https://caido' });
    setTimeout(() => room.emit(RoomEvent.DtmfReceived, 2, '2'), 10);

    await expect(result).resolves.toMatchObject({ digit: '2', callbackStatus: null });
  });

  describe('say()', () => {
    it('reproduce en el room sin discar', async () => {
      const { session, sip } = buildSession(answered);

      const result = await session.say({ audioUrl: 'https://ejemplo/prompt.mp3', room: 'demo' });

      expect(result).toMatchObject({ room: 'demo', digit: null });
      expect(typeof result.finishedAt).toBe('string');
      expect(sip.dial).not.toHaveBeenCalled();
    });

    it('con waitForDigit espera la tecla', async () => {
      const { room, session } = buildSession(answered);
      const result = session.say({ audioUrl: 'https://ejemplo/prompt.mp3', waitForDigit: true, digitTimeoutMs: 500 });
      setTimeout(() => room.emit(RoomEvent.DtmfReceived, 2, '2'), 10);

      await expect(result).resolves.toMatchObject({ digit: '2' });
    });

    it('sin waitForDigit no se queda esperando aunque marquen', async () => {
      const { room, session } = buildSession(answered, (r) => r.emit(RoomEvent.DtmfReceived, 1, '1'));
      void room;

      await expect(session.say({ audioUrl: 'https://ejemplo/prompt.mp3' })).resolves.toMatchObject({ digit: null });
    });
  });

  describe('hangup()', () => {
    beforeEach(() => {
      rooms.listParticipants.mockClear();
      rooms.removeParticipant.mockClear();
    });

    it('saca del room solo a los participantes SIP', async () => {
      const { session } = buildSession(answered);

      await expect(session.hangup('demo')).resolves.toEqual({ room: 'demo', hungUp: ['sip-1', 'sip-2'] });
      expect(rooms.removeParticipant).toHaveBeenCalledTimes(2);
      expect(rooms.removeParticipant).toHaveBeenCalledWith('demo', 'sip-1');
    });

    it('corta una sola llamada si le pasás la identity', async () => {
      const { session } = buildSession(answered);

      await expect(session.hangup('demo', 'sip-2')).resolves.toEqual({ room: 'demo', hungUp: ['sip-2'] });
      expect(rooms.removeParticipant).toHaveBeenCalledTimes(1);
    });

    it('no falla si el room ya no existe', async () => {
      rooms.listParticipants.mockRejectedValueOnce(new Error('room not found'));
      const { session } = buildSession(answered);

      await expect(session.hangup('fantasma')).resolves.toEqual({ room: 'fantasma', hungUp: [] });
      expect(rooms.removeParticipant).not.toHaveBeenCalled();
    });

    it('sin resetRotation no toca las rondas del evento en curso', async () => {
      const { session } = buildSession(answered);
      const opts = { to: '111', audioPath, digitTimeoutMs: 20 };

      await session.run(opts); // ronda 1
      await session.hangup('demo');

      await expect(session.run(opts)).resolves.toMatchObject({ round: 2 });
    });

    it('con resetRotation y la lista, el próximo evento arranca en la ronda 1', async () => {
      const { session } = buildSession(answered);
      const opts = { to: '111, 222', audioPath, digitTimeoutMs: 20 };

      await session.run(opts); // 111
      await session.run(opts); // 222
      await session.run(opts); // 111, ronda 2
      await expect(session.hangup('demo', undefined, { to: '111,222' })).resolves.toMatchObject({
        rotationReset: '111,222',
      });

      await expect(session.run(opts)).resolves.toMatchObject({ to: '111', round: 1, toIndex: 0 });
    });

    it('reinicia solo la lista indicada; sin clave reinicia todas', async () => {
      const { session } = buildSession(answered);
      const a = { to: '111', audioPath, digitTimeoutMs: 20 };
      const b = { to: '222', audioPath, digitTimeoutMs: 20 };

      await session.run(a);
      await session.run(b);
      await session.hangup('demo', undefined, { to: '111' });
      await expect(session.run(a)).resolves.toMatchObject({ round: 1 });
      await expect(session.run(b)).resolves.toMatchObject({ round: 2 });

      await expect(session.hangup('demo', undefined, {})).resolves.toMatchObject({ rotationReset: 'all' });
      await expect(session.run(b)).resolves.toMatchObject({ round: 1 });
    });
  });

  it('pide el audio antes de discar, y falla claro si no hay ninguno', async () => {
    const { session, sip } = buildSession(answered);

    await expect(session.run({ to: '+549' })).rejects.toThrow(/audioUrl\/audioPath/);
    expect(sip.dial).not.toHaveBeenCalled();
  });
});
