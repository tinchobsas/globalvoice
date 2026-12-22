import { EventEmitter } from 'node:events';
import { AddressInfo } from 'node:net';
import { createServer, Server } from 'node:http';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Room, RoomEvent } from '@livekit/rtc-node';
import { fakeConfig } from '../config/testing';
import { VoicebotConfig } from '../config/voicebot-config';
import { LiveKitService } from '../livekit/livekit.service';
import { DialResult, SipService } from '../sip/sip.service';
import { AudioLoaderService } from './audio-loader.service';
import { CallSessionService } from './call-session.service';
import { CallsController } from './calls.controller';
import { PhoneRotationService } from './phone-rotation.service';

/**
 * Contrato HTTP de /calls, /calls/say y /calls/hangup tal como los ve n8n: CONGELADO por
 * decisión del usuario (2026-10-24). Ruta, método, nombres/tipos/defaults del body, forma
 * de la respuesta y códigos HTTP no cambian; lo nuevo va en endpoints nuevos. Si un test de
 * acá falla, el cambio rompe a n8n: no se arregla el test, se arregla el cambio.
 *
 * Va por HTTP de verdad (app Nest en un puerto libre) con el controller y CallSessionService
 * reales; se simulan solo LiveKit, el SIP y el audio. El callback va a un servidor HTTP local.
 */

/** Room falso: connect/disconnect y los eventos (teclas, corte). */
class FakeRoom extends EventEmitter {
  connect = jest.fn(async () => undefined);
  disconnect = jest.fn(async () => undefined);
}

const ANSWERED: DialResult = { answered: true, room: 'demo', identity: 'sip-1', sipCallId: 'SCL_1' };
const NO_ANSWER: DialResult = { answered: false, room: 'demo', identity: 'sip-1', reason: 'timeout' };

/** Claves de la respuesta de POST /calls (modo sync) cuando se discó. */
const CALL_KEYS = ['answered', 'digit', 'durationMs', 'finishedAt', 'lastAttempt', 'maxRounds', 'outcome', 'room', 'round', 'to', 'toCount', 'toIndex'];

describe('CallsController (contrato HTTP congelado para n8n)', () => {
  let app: INestApplication;
  let base: string;
  let env: Record<string, string | undefined>;
  let room: FakeRoom;
  /** Qué hacer mientras "suena" el audio: marcar una tecla, cortar, nada. */
  let onPlay: (room: FakeRoom) => void;
  let dial: jest.Mock;
  let load: jest.Mock;
  let participants: { identity: string; kind: number }[];
  const removeParticipant = jest.fn(async () => undefined);
  const listParticipants = jest.fn(async () => participants);

  let callbackServer: Server;
  let callbackUrl: string;
  let callbacks: unknown[];
  let callbackStatus: number;

  beforeAll(async () => {
    callbackServer = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        callbacks.push(JSON.parse(body));
        res.statusCode = callbackStatus;
        res.end();
      });
    });
    await new Promise<void>((resolve) => callbackServer.listen(0, '127.0.0.1', resolve));
    callbackUrl = `http://127.0.0.1:${(callbackServer.address() as AddressInfo).port}/hook`;
  });

  afterAll(async () => {
    await new Promise((resolve) => callbackServer.close(resolve));
  });

  beforeEach(async () => {
    env = { CALL_DIGIT_TIMEOUT_MS: '200' };
    room = new FakeRoom();
    onPlay = () => undefined;
    dial = jest.fn(async () => ANSWERED);
    load = jest.fn(async () => ({ sampleRate: 16000, channels: 1, samples: new Int16Array(160) }));
    participants = [
      { identity: 'sip-1', kind: 3 }, // ParticipantInfo_Kind.SIP
      { identity: 'sip-2', kind: 3 },
      { identity: 'bot-9', kind: 0 }, // STANDARD: no se toca
    ];
    removeParticipant.mockClear();
    listParticipants.mockClear();
    callbacks = [];
    callbackStatus = 200;

    const config = fakeConfig(env);
    const livekit = {
      url: 'ws://lk',
      room: 'demo',
      mintBotToken: async () => 'jwt',
      rooms: { listParticipants, removeParticipant },
    } as unknown as LiveKitService;

    // Los dos puntos de extensión que CallSessionService ya expone para los tests.
    class TestSession extends CallSessionService {
      protected createRoom(): Room {
        return room as unknown as Room;
      }
      protected async publishPrompt() {
        return { play: async () => onPlay(room), close: async () => undefined };
      }
    }
    const session = new TestSession(
      config,
      livekit,
      { dial } as unknown as SipService,
      { load } as unknown as AudioLoaderService,
      new PhoneRotationService(),
    );

    const moduleRef = await Test.createTestingModule({
      controllers: [CallsController],
      providers: [
        { provide: CallSessionService, useValue: session },
        { provide: VoicebotConfig, useValue: config },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.enableCors({ origin: true }); // como main.ts
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await app.close();
  });

  const post = async (path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };

  const pressDuringAudio = (digit: string) => {
    onPlay = (r) => r.emit(RoomEvent.DtmfReceived, Number(digit), digit);
  };

  const badRequest = (message: string) => ({ statusCode: 400, error: 'Bad Request', message });

  describe('POST /calls', () => {
    it('sin "to" (o en blanco) → 400 con el mensaje de siempre', async () => {
      const expected = badRequest('Falta "to": el número a discar (o varios separados por comas)');
      for (const body of [{}, { to: '   ' }]) {
        expect(await post('/calls', body)).toEqual({ status: 400, body: expected });
      }
      expect(dial).not.toHaveBeenCalled();
    });

    it('sync: 200 con el resultado completo cuando marcan una tecla', async () => {
      pressDuringAudio('1');
      const { status, body } = await post('/calls', { to: ' 1158855098 ', audioUrl: 'https://x/a.mp3' });

      expect(status).toBe(200);
      expect(Object.keys(body).sort()).toEqual([...CALL_KEYS, 'sipCallId'].sort());
      expect(body).toMatchObject({
        outcome: 'digit',
        answered: true,
        digit: '1',
        to: '1158855098',
        toIndex: 0,
        toCount: 1,
        round: 1,
        maxRounds: 3, // CALL_MAX_ROUNDS por defecto
        lastAttempt: true,
        room: 'demo', // LIVEKIT_ROOM por defecto
        sipCallId: 'SCL_1',
      });
      expect(typeof body.durationMs).toBe('number');
      expect(new Date(body.finishedAt).toISOString()).toBe(body.finishedAt);
      expect(dial).toHaveBeenCalledWith('1158855098', undefined, 'demo');
      expect(load).toHaveBeenCalledWith({ url: 'https://x/a.mp3' });
    });

    it('sync: no-digit, hangup y no-answer, con digit siempre presente como null', async () => {
      const noDigit = await post('/calls', { to: '201', audioPath: './a.wav', digitTimeoutMs: 50 });
      expect(noDigit.status).toBe(200);
      expect(noDigit.body).toMatchObject({ outcome: 'no-digit', answered: true, digit: null, sipCallId: 'SCL_1' });

      onPlay = (r) => r.emit(RoomEvent.ParticipantDisconnected, {});
      const hangup = await post('/calls', { to: '202', audioPath: './a.wav' });
      expect(hangup.body).toMatchObject({ outcome: 'hangup', answered: true, digit: null });

      dial.mockResolvedValueOnce(NO_ANSWER);
      const noAnswer = await post('/calls', { to: '203', audioPath: './a.wav' });
      expect(noAnswer.status).toBe(200);
      expect(Object.keys(noAnswer.body).sort()).toEqual([...CALL_KEYS, 'reason'].sort());
      expect(noAnswer.body).toMatchObject({ outcome: 'no-answer', answered: false, digit: null, reason: 'timeout' });
    });

    it('respeta room, digits y digitTimeoutMs del body', async () => {
      pressDuringAudio('9');
      const { body } = await post('/calls', { to: '201', audioPath: './a.wav', room: 'sala-7', digits: ['9'], digitTimeoutMs: 50 });
      expect(body).toMatchObject({ outcome: 'digit', digit: '9', room: 'sala-7' });
      expect(dial).toHaveBeenCalledWith('201', undefined, 'sala-7');
    });

    it('teclas por defecto: CALL_DIGITS = 1,2 (otra tecla no cuenta)', async () => {
      pressDuringAudio('3');
      const { body } = await post('/calls', { to: '201', audioPath: './a.wav', digitTimeoutMs: 50 });
      expect(body).toMatchObject({ outcome: 'no-digit', digit: null });
    });

    it('rota una lista por comas, cuenta rondas y al agotarse responde exhausted sin discar', async () => {
      const to = '201, 202';
      const picks = [];
      for (let i = 0; i < 4; i++) {
        const { body } = await post('/calls', { to, audioPath: './a.wav', maxRounds: 2, digitTimeoutMs: 10 });
        picks.push([body.to, body.toIndex, body.toCount, body.round, body.maxRounds, body.lastAttempt]);
      }
      expect(picks).toEqual([
        ['201', 0, 2, 1, 2, false],
        ['202', 1, 2, 1, 2, false],
        ['201', 0, 2, 2, 2, false],
        ['202', 1, 2, 2, 2, true],
      ]);

      dial.mockClear();
      const exhausted = await post('/calls', { to, audioPath: './a.wav', maxRounds: 2 });
      expect(exhausted.status).toBe(200);
      expect(Object.keys(exhausted.body).sort()).toEqual([...CALL_KEYS, 'reason'].sort());
      expect(exhausted.body).toMatchObject({
        outcome: 'exhausted',
        answered: false,
        digit: null,
        to, // la lista tal como llegó (sin el trim de cada número)
        toIndex: -1,
        toCount: 2,
        maxRounds: 2,
        lastAttempt: true,
        reason: 'Se agotaron las 2 ronda(s) sobre 2 número(s)',
      });
      expect(dial).not.toHaveBeenCalled();

      // El request siguiente ya es una campaña nueva.
      const again = await post('/calls', { to, audioPath: './a.wav', maxRounds: 2, digitTimeoutMs: 10 });
      expect(again.body).toMatchObject({ to: '201', round: 1 });
    });

    it('resetRotation: true arranca la lista de cero; rotationKey separa cursores', async () => {
      await post('/calls', { to: '201,202', audioPath: './a.wav', digitTimeoutMs: 10 });
      const reset = await post('/calls', { to: '201,202', audioPath: './a.wav', resetRotation: true, digitTimeoutMs: 10 });
      expect(reset.body).toMatchObject({ to: '201', toIndex: 0, round: 1 });

      const otherKey = await post('/calls', { to: '201,202', rotationKey: 'campaña-b', audioPath: './a.wav', digitTimeoutMs: 10 });
      expect(otherKey.body).toMatchObject({ to: '201', toIndex: 0 });
    });

    it('CALL_MAX_ROUNDS cambia el tope por defecto', async () => {
      env.CALL_MAX_ROUNDS = '1';
      const { body } = await post('/calls', { to: '201', audioPath: './a.wav', digitTimeoutMs: 10 });
      expect(body).toMatchObject({ maxRounds: 1, lastAttempt: true });
    });

    it('sin audio en el body ni en la config → 400', async () => {
      expect(await post('/calls', { to: '201' })).toEqual({
        status: 400,
        body: badRequest('Falta el audio: pasá audioUrl/audioPath, o configurá CALL_AUDIO_URL/CALL_AUDIO_PATH'),
      });
    });

    it('sync con callbackUrl: POSTea el resultado y lo devuelve con callbackStatus', async () => {
      callbackStatus = 202;
      pressDuringAudio('2');
      const { status, body } = await post('/calls', { to: '201', audioPath: './a.wav', callbackUrl });

      expect(status).toBe(200);
      expect(body).toMatchObject({ outcome: 'digit', digit: '2', callbackStatus: 202 });
      expect(callbacks).toHaveLength(1);
      const { callbackStatus: _omit, ...sent } = body;
      expect(callbacks[0]).toEqual(sent);
    });

    it('sync: CALL_CALLBACK_URL es el callback por defecto; si no llega, callbackStatus = null', async () => {
      env.CALL_CALLBACK_URL = callbackUrl;
      const ok = await post('/calls', { to: '201', audioPath: './a.wav', digitTimeoutMs: 10 });
      expect(ok.body.callbackStatus).toBe(200);
      expect(callbacks).toHaveLength(1);

      env.CALL_CALLBACK_URL = 'http://127.0.0.1:1/nadie';
      const failed = await post('/calls', { to: '202', audioPath: './a.wav', digitTimeoutMs: 10 });
      expect(failed.status).toBe(200);
      expect(failed.body.callbackStatus).toBeNull();
    });

    it('async sin callbackUrl ni CALL_CALLBACK_URL → 400 y no disca', async () => {
      expect(await post('/calls', { to: '201', audioPath: './a.wav', async: true })).toEqual({
        status: 400,
        body: badRequest('En modo async hace falta callbackUrl (o CALL_CALLBACK_URL): sin eso el resultado se pierde'),
      });
      expect(dial).not.toHaveBeenCalled();
    });

    it('async: 200 al toque con {accepted, to, callbackUrl} y el resultado llega por el callback', async () => {
      pressDuringAudio('1');
      const { status, body } = await post('/calls', { to: ' 201 ', audioPath: './a.wav', async: true, callbackUrl });

      expect(status).toBe(200);
      expect(body).toEqual({ accepted: true, to: '201', callbackUrl });

      await waitFor(() => callbacks.length === 1);
      expect(callbacks[0]).toMatchObject({ outcome: 'digit', digit: '1', to: '201' });
    });

    it('async: toma CALL_CALLBACK_URL si el body no trae callbackUrl', async () => {
      env.CALL_CALLBACK_URL = callbackUrl;
      const { body } = await post('/calls', { to: '201', audioPath: './a.wav', async: true, digitTimeoutMs: 10 });
      expect(body).toEqual({ accepted: true, to: '201', callbackUrl });
      await waitFor(() => callbacks.length === 1);
    });

    it('async: un error de la llamada no cambia la respuesta (ya se dio por aceptada)', async () => {
      dial.mockRejectedValueOnce(new Error('SIP caído'));
      const { status, body } = await post('/calls', { to: '201', audioPath: './a.wav', async: true, callbackUrl });
      expect(status).toBe(200);
      expect(body).toEqual({ accepted: true, to: '201', callbackUrl });
    });
  });

  describe('POST /calls/say', () => {
    it('sin audioUrl/audioPath ni CALL_AUDIO_URL → 400 (CALL_AUDIO_PATH solo no alcanza)', async () => {
      env.CALL_AUDIO_PATH = './a.wav';
      expect(await post('/calls/say', {})).toEqual({ status: 400, body: badRequest('Falta el audio: pasá audioUrl o audioPath') });
      expect(await post('/calls/say', { audioUrl: '  ' })).toEqual({ status: 400, body: badRequest('Falta el audio: pasá audioUrl o audioPath') });
    });

    it('200 con {room, digit: null, durationMs, finishedAt}; room por defecto LIVEKIT_ROOM', async () => {
      const { status, body } = await post('/calls/say', { audioUrl: 'https://x/a.mp3' });
      expect(status).toBe(200);
      expect(Object.keys(body).sort()).toEqual(['digit', 'durationMs', 'finishedAt', 'room']);
      expect(body).toMatchObject({ room: 'demo', digit: null });
      expect(load).toHaveBeenCalledWith({ url: 'https://x/a.mp3' });
      expect(dial).not.toHaveBeenCalled();
    });

    it('con CALL_AUDIO_URL en la config alcanza un body vacío', async () => {
      env.CALL_AUDIO_URL = 'https://x/default.mp3';
      const { status } = await post('/calls/say', {});
      expect(status).toBe(200);
      expect(load).toHaveBeenCalledWith({ url: 'https://x/default.mp3' });
    });

    it('sin waitForDigit no espera tecla aunque la marquen', async () => {
      pressDuringAudio('1');
      const { body } = await post('/calls/say', { audioPath: './a.wav', room: 'sala-7' });
      expect(body).toMatchObject({ room: 'sala-7', digit: null });
    });

    it('waitForDigit: devuelve la tecla; callbackUrl → callbackStatus', async () => {
      pressDuringAudio('2');
      const { body } = await post('/calls/say', { audioPath: './a.wav', waitForDigit: true, callbackUrl });
      expect(body).toMatchObject({ digit: '2', callbackStatus: 200 });
      expect(callbacks).toHaveLength(1);
      expect(callbacks[0]).toMatchObject({ room: 'demo', digit: '2' });
    });
  });

  describe('POST /calls/hangup', () => {
    it('sin body: corta todos los SIP del room por defecto y deja a los demás', async () => {
      const { status, body } = await post('/calls/hangup');
      expect(status).toBe(200);
      expect(body).toEqual({ room: 'demo', hungUp: ['sip-1', 'sip-2'] });
      expect(listParticipants).toHaveBeenCalledWith('demo');
      expect(removeParticipant.mock.calls).toEqual([
        ['demo', 'sip-1'],
        ['demo', 'sip-2'],
      ]);
    });

    it('con identity corta solo esa; con room usa ese room', async () => {
      const { body } = await post('/calls/hangup', { room: ' sala-7 ', identity: ' sip-2 ' });
      expect(body).toEqual({ room: 'sala-7', hungUp: ['sip-2'] });
    });

    it('idempotente: si no hay nadie (o el room no existe) → 200 con hungUp vacío', async () => {
      participants = [];
      expect(await post('/calls/hangup', {})).toEqual({ status: 200, body: { room: 'demo', hungUp: [] } });

      listParticipants.mockRejectedValueOnce(new Error('room not found'));
      expect(await post('/calls/hangup', { room: 'no-existe' })).toEqual({ status: 200, body: { room: 'no-existe', hungUp: [] } });
    });

    it('resetRotation true o "true" (como lo manda n8n) reinicia la rotación de esa lista', async () => {
      for (const resetRotation of [true, 'true']) {
        const { body } = await post('/calls/hangup', { resetRotation, to: ' 201 , 202 ' });
        expect(body).toEqual({ room: 'demo', hungUp: ['sip-1', 'sip-2'], rotationReset: '201,202' });
      }
    });

    it('rotationKey le gana a to; sin ninguno reinicia todas ("all"); otro valor no reinicia', async () => {
      expect((await post('/calls/hangup', { resetRotation: true, to: '201', rotationKey: 'campaña-b' })).body.rotationReset).toBe('campaña-b');
      expect((await post('/calls/hangup', { resetRotation: true })).body.rotationReset).toBe('all');
      for (const resetRotation of [false, 'false', 'TRUE', 1]) {
        const { body } = await post('/calls/hangup', { resetRotation, to: '201' });
        expect(body).toEqual({ room: 'demo', hungUp: ['sip-1', 'sip-2'] });
      }
    });

    it('el reinicio de verdad libera el cursor: la próxima llamada arranca en el primer número', async () => {
      await post('/calls', { to: '201,202', audioPath: './a.wav', digitTimeoutMs: 10 });
      await post('/calls/hangup', { resetRotation: 'true', to: '201,202' });
      const { body } = await post('/calls', { to: '201,202', audioPath: './a.wav', digitTimeoutMs: 10 });
      expect(body).toMatchObject({ to: '201', toIndex: 0, round: 1 });
    });
  });

  it('solo POST: GET a los tres endpoints → 404', async () => {
    for (const path of ['/calls', '/calls/say', '/calls/hangup']) {
      expect((await fetch(`${base}${path}`)).status).toBe(404);
    }
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > until) throw new Error('waitFor: no se cumplió a tiempo');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
