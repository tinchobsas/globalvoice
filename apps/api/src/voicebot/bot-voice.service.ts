import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
} from '@livekit/rtc-node';
import { LiveKitService } from '../livekit/livekit.service';

const FRAME_MS = 20;
/** Silencio antes de hablar si el track venía callado, para que no se coma la primera sílaba. */
const LEAD_IN_MS = 100;
/**
 * Tope de la espera a que alguien se suscriba al track recién publicado. Lo que se reproduce
 * antes de eso se pierde: medido 2026-10-24, 190–320 ms del comienzo del saludo; esperando la
 * suscripción, 0–30 ms. La suscripción llega 100–450 ms después de publicar.
 */
const SUBSCRIBE_WAIT_MS = 1000;

export interface PlayOptions {
  sampleRate: number;
  /** Corta la reproducción en el acto (interrupción): se vacía lo que estaba en cola. */
  signal: AbortSignal;
  /** Se llama al mandar el primer frame con audio (para medir la latencia). */
  onStart?: () => void;
}

export interface PlayResult {
  interrupted: boolean;
  /** Samples (por canal) de `chunks` que llegaron a sonar. Si se cortó, estimado por la cola. */
  playedSamples: number;
}

interface Voice {
  room: Room;
  source: AudioSource;
  sampleRate: number;
  /** Una reproducción a la vez por room. */
  busy: Promise<unknown>;
  idleTimer?: NodeJS.Timeout;
  /** Lo sacamos nosotros (close): el Disconnected que sigue no es una caída. */
  closing?: boolean;
}

/**
 * La voz del bot en un room de LiveKit, con una conexión que queda abierta entre respuestas:
 * entrar al room y publicar el track cuesta ~0,4 s, que antes se pagaban en cada respuesta
 * (docs/LATENCIA.md). Reproduce audio que llega de a pedazos, a medida que el TTS lo genera.
 * Si el room queda GLOBALVOICE_VOICE_IDLE_MS sin hablar, el bot sale; vuelve a entrar al próximo.
 * Si cambian las credenciales de LiveKit (desde pci), sale de todos los rooms: también
 * vuelve a entrar en la próxima respuesta, ya con las nuevas.
 */
@Injectable()
export class BotVoiceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BotVoiceService.name);
  private readonly voices = new Map<string, Promise<Voice>>();
  private unwatch?: () => void;

  constructor(
    private readonly config: VoicebotConfig,
    private readonly livekit: LiveKitService,
  ) {}

  onModuleInit(): void {
    this.unwatch = this.config.watch(['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'], async (change) => {
      if (change.first || this.voices.size === 0) return;
      this.logger.log('Cambiaron las credenciales de LiveKit: el bot sale de los rooms y vuelve a entrar en la próxima respuesta');
      await this.closeAll();
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.unwatch?.();
    await this.closeAll();
  }

  private async closeAll(): Promise<void> {
    await Promise.all([...this.voices.keys()].map((room) => this.close(room)));
  }

  async play(roomName: string, chunks: AsyncIterable<Int16Array>, options: PlayOptions): Promise<PlayResult> {
    const voice = await this.voice(roomName, options.sampleRate);
    const run = voice.busy.then(() => this.capture(voice, chunks, options));
    voice.busy = run.catch(() => undefined);
    try {
      return await run;
    } catch (error) {
      // Lo más probable: se cayó la conexión. La próxima vez se vuelve a entrar.
      void this.close(roomName);
      throw error;
    } finally {
      if (!voice.closing) this.armIdleTimer(roomName, voice);
    }
  }

  /** Para los tests. */
  protected createRoom(): Room {
    return new Room();
  }

  protected subscribeWaitMs = SUBSCRIBE_WAIT_MS;

  /**
   * Entra al room y publica la voz ya, sin reproducir nada: al atender una llamada, en paralelo
   * con el turno `start`, así el que llama ya está suscripto cuando sale el saludo (H3).
   */
  async prepare(roomName: string, sampleRate: number): Promise<void> {
    try {
      const voice = await this.voice(roomName, sampleRate);
      this.armIdleTimer(roomName, voice);
    } catch (error) {
      this.logger.warn(`[${roomName}] no se pudo preparar la voz del bot: ${(error as Error).message}`);
    }
  }

  private async capture(voice: Voice, chunks: AsyncIterable<Int16Array>, options: PlayOptions): Promise<PlayResult> {
    const { source, sampleRate } = voice;
    const { signal } = options;
    const frameSamples = Math.floor((sampleRate * FRAME_MS) / 1000);
    const send = (data: Int16Array) => source.captureFrame(new AudioFrame(data, sampleRate, 1, data.length));

    if (source.queuedDuration === 0) await send(new Int16Array(Math.floor((sampleRate * LEAD_IN_MS) / 1000)));

    let captured = 0;
    let carry = new Int16Array(0);
    reading: for await (const chunk of chunks) {
      if (signal.aborted || voice.closing) break;
      const pcm = carry.length ? concat(carry, chunk) : chunk;
      let at = 0;
      for (; at + frameSamples <= pcm.length; at += frameSamples) {
        await send(pcm.slice(at, at + frameSamples));
        if (captured === 0) options.onStart?.();
        captured += frameSamples;
        if (signal.aborted || voice.closing) break reading;
      }
      carry = pcm.slice(at);
    }
    if (!signal.aborted && !voice.closing && carry.length > 0) {
      const last = new Int16Array(frameSamples); // el último frame se completa con silencio
      last.set(carry);
      await send(last);
      if (captured === 0) options.onStart?.();
      captured += carry.length;
    }

    if (!signal.aborted && !voice.closing) {
      await Promise.race([source.waitForPlayout(), new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))]);
    }
    // Cerrada sin abort (no debería pasar: el fin de llamada aborta el turno): tampoco se toca.
    if (voice.closing && !signal.aborted) return { interrupted: true, playedSamples: captured };
    if (!signal.aborted) return { interrupted: false, playedSamples: captured };

    // La llamada terminó (close) mientras sonaba: la fuente ya está cerrada y rtc-node falla con
    // "handle not found" si se la toca. No queda nada que vaciar.
    if (voice.closing) return { interrupted: true, playedSamples: captured };
    // Lo que sonó = lo enviado menos lo que seguía en cola (queuedDuration va en ms).
    const queued = Math.round((source.queuedDuration * sampleRate) / 1000);
    source.clearQueue();
    return { interrupted: true, playedSamples: Math.max(0, captured - queued) };
  }

  private voice(roomName: string, sampleRate: number): Promise<Voice> {
    const existing = this.voices.get(roomName);
    if (existing) {
      return existing.then(async (voice) => {
        if (voice.room.isConnected && voice.sampleRate === sampleRate) return voice;
        await this.close(roomName);
        return this.voice(roomName, sampleRate);
      });
    }
    const created = this.connect(roomName, sampleRate);
    this.voices.set(roomName, created);
    created.catch(() => this.voices.delete(roomName));
    return created;
  }

  private async connect(roomName: string, sampleRate: number): Promise<Voice> {
    const startedAt = Date.now();
    const room = this.createRoom();
    const token = await this.livekit.mintBotToken(`voicebot-${roomName}`, roomName);
    await room.connect(this.livekit.url, token, { autoSubscribe: false, dynacast: true });

    const source = new AudioSource(sampleRate, 1);
    const track = LocalAudioTrack.createAudioTrack('voicebot', source);
    // Antes de publicar, para no perder el evento si la suscripción llega enseguida.
    const subscribed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), this.subscribeWaitMs);
      timer.unref?.();
      room.once(RoomEvent.LocalTrackSubscribed, () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    await room.localParticipant?.publishTrack(track, new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
    const publishedAt = Date.now();
    const voice: Voice = { room, source, sampleRate, busy: Promise.resolve() };
    room.on(RoomEvent.Disconnected, () => void this.dropped(roomName, voice));

    // Nadie oye lo que se manda antes de que se suscriban: se esperaría la primera palabra.
    const heard = await subscribed;
    const waited = Date.now() - publishedAt;
    this.logger.log(
      `[${roomName}] bot conectado en ${Date.now() - startedAt} ms (queda en el room); ` +
        (heard ? `oyente suscripto a los ${waited} ms de publicar` : `nadie se suscribió en ${waited} ms: habla igual`),
    );
    return voice;
  }

  /**
   * El room se cerró. Si fue por close() (fin de llamada, inactividad, credenciales) no hay nada
   * más que hacer. Si se cayó, se suelta esta voz (timer y source) y se saca del mapa solo si la
   * entrada sigue siendo ella: puede haber ya otra conexión al mismo room que no hay que tocar.
   */
  private async dropped(roomName: string, voice: Voice): Promise<void> {
    if (voice.closing) {
      this.logger.debug(`[${roomName}] el bot salió del room`);
      return;
    }
    this.logger.warn(`[${roomName}] el bot quedó desconectado: se reconecta en la próxima respuesta`);
    voice.closing = true;
    clearTimeout(voice.idleTimer);
    const entry = this.voices.get(roomName);
    if (entry && (await entry.catch(() => undefined)) === voice && this.voices.get(roomName) === entry) {
      this.voices.delete(roomName);
    }
    await voice.source.close().catch(() => undefined);
  }

  private armIdleTimer(roomName: string, voice: Voice): void {
    clearTimeout(voice.idleTimer);
    const idleMs = Number(this.config.get<string>('GLOBALVOICE_VOICE_IDLE_MS', '600000'));
    voice.idleTimer = setTimeout(() => void this.close(roomName), idleMs);
    voice.idleTimer.unref?.();
  }

  /** Saca al bot del room de habla. Al cortar una llamada se llama en el acto: no se espera GLOBALVOICE_VOICE_IDLE_MS. */
  async close(roomName: string): Promise<void> {
    const pending = this.voices.get(roomName);
    this.voices.delete(roomName);
    const voice = await pending?.catch(() => undefined);
    if (!voice || voice.closing) return;
    voice.closing = true;
    clearTimeout(voice.idleTimer);
    await voice.source.close().catch(() => undefined);
    await voice.room.disconnect().catch(() => undefined);
  }
}

function concat(a: Int16Array, b: Int16Array): Int16Array {
  const out = new Int16Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
