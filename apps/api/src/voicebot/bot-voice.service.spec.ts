import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { Room, RoomEvent } from '@livekit/rtc-node';
import { fakeConfig } from '../config/testing';
import { LiveKitService } from '../livekit/livekit.service';
import { BotVoiceService } from './bot-voice.service';

// El stub de rtc-node no trae AudioSource ni el track: acá alcanzan versiones mudas.
jest.mock('@livekit/rtc-node', () => {
  const actual = jest.requireActual('@livekit/rtc-node');
  return {
    ...actual,
    // Como la real: cerrada, cualquier uso falla con "handle not found".
    AudioSource: class {
      closed = false;
      queued = 0;
      close = jest.fn(async () => {
        this.closed = true;
      });
      private check() {
        if (this.closed) throw new Error('invalid request: handle not found (ClearAudioBuffer)');
      }
      get queuedDuration() {
        this.check();
        return this.queued;
      }
      captureFrame = jest.fn(async () => {
        this.check();
        this.queued += 20;
      });
      clearQueue = jest.fn(() => {
        this.check();
        this.queued = 0;
      });
      waitForPlayout = () => new Promise(() => undefined); // no termina sola
    },
    LocalAudioTrack: { createAudioTrack: () => ({}) },
  };
});

/** Room falso: conecta al toque y, como el real, emite Disconnected también al salir uno mismo. */
class FakeRoom extends EventEmitter {
  isConnected = false;
  /** Cuándo se suscribe "el que llama" tras publicar (null = nunca). */
  static subscribeAfterMs: number | null = 0;
  localParticipant = {
    publishTrack: jest.fn(async () => {
      const after = FakeRoom.subscribeAfterMs;
      if (after !== null) setTimeout(() => this.emit(RoomEvent.LocalTrackSubscribed), after);
    }),
  };
  connect = jest.fn(async () => {
    this.isConnected = true;
  });
  disconnect = jest.fn(async () => {
    this.isConnected = false;
    this.emit(RoomEvent.Disconnected);
  });
}

class TestBotVoice extends BotVoiceService {
  rooms: FakeRoom[] = [];
  protected subscribeWaitMs = 100;
  protected createRoom(): Room {
    const room = new FakeRoom();
    this.rooms.push(room);
    return room as unknown as Room;
  }
  /** Entra al room sin reproducir nada (lo mismo que hace play antes de capturar). */
  enter(room: string) {
    return (this as unknown as { voice(r: string, s: number): Promise<unknown> }).voice(room, 16000);
  }
  get size() {
    return (this as unknown as { voices: Map<string, unknown> }).voices.size;
  }
}

describe('BotVoiceService: salir del room', () => {
  let service: TestBotVoice;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    const livekit = { url: 'ws://lk', mintBotToken: async () => 'jwt' } as unknown as LiveKitService;
    service = new TestBotVoice(fakeConfig(), livekit);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    FakeRoom.subscribeAfterMs = 0;
  });

  it('close() al cortar la llamada no se reporta como caída y no deja nada en el mapa', async () => {
    await service.enter('int-_201_a');
    await service.close('int-_201_a');
    expect(service.rooms[0].disconnect).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(service.size).toBe(0);
  });

  it('una caída de verdad avisa y suelta la voz', async () => {
    await service.enter('a');
    service.rooms[0].emit(RoomEvent.Disconnected);
    await new Promise((resolve) => setImmediate(resolve));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(service.size).toBe(0);
  });

  it('la caída de una conexión vieja no saca del mapa a la nueva del mismo room', async () => {
    await service.enter('a');
    const old = service.rooms[0];
    old.isConnected = false; // se cayó, pero el evento todavía no llegó
    await service.enter('a'); // la próxima respuesta reconecta
    expect(service.rooms).toHaveLength(2);
    old.emit(RoomEvent.Disconnected);
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.size).toBe(1);
  });

  it('no da la voz por lista hasta que alguien se suscribe a su track (si no, se pierde el principio)', async () => {
    FakeRoom.subscribeAfterMs = 60;
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const started = Date.now();
    await service.enter('a');
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    expect(log.mock.calls.at(-1)?.[0]).toMatch(/oyente suscripto a los \d+ ms de publicar/);
  });

  it('si nadie se suscribe, espera como mucho el tope y habla igual (lo dice el log)', async () => {
    FakeRoom.subscribeAfterMs = null;
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const started = Date.now();
    await service.enter('a');
    expect(Date.now() - started).toBeLessThan(400);
    expect(log.mock.calls.at(-1)?.[0]).toMatch(/nadie se suscribió en \d+ ms: habla igual/);
  });

  it('cortar mientras suena: el turno abortado no toca la fuente cerrada (handle not found)', async () => {
    const abort = new AbortController();
    async function* chunks() {
      yield new Int16Array(16000);
    }
    const playing = service.play('a', chunks(), { sampleRate: 16000, signal: abort.signal });
    await new Promise((resolve) => setTimeout(resolve, 20)); // ya está esperando que termine de sonar
    await service.close('a'); // fin de la llamada: cierra la fuente
    abort.abort(); // y el turno se aborta
    await expect(playing).resolves.toMatchObject({ interrupted: true });
  });

  it('prepare entra al room sin reproducir y la próxima reproducción usa esa conexión', async () => {
    await service.prepare('a', 16000);
    expect(service.rooms).toHaveLength(1);
    expect(service.size).toBe(1);
    await service.enter('a');
    expect(service.rooms).toHaveLength(1); // no reconecta
  });
});
