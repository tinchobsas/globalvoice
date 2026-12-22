import { BadRequestException, Injectable, Logger } from '@nestjs/common';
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
import { ParticipantInfo_Kind } from '@livekit/protocol';
import { SipService } from '../sip/sip.service';
import { AudioLoaderService } from './audio-loader.service';
import { PhoneRotationService } from './phone-rotation.service';
import { PcmAudio, toFrames } from './wav';

export interface CallSessionOptions {
  /**
   * Número a discar, o varios separados por comas. Con una lista, cada pasada disca
   * el siguiente en el orden dado y vuelve al primero al terminar.
   */
  to: string;
  /** Identifica el cursor del round-robin. Default: la lista misma. */
  rotationKey?: string;
  /** Vueltas completas a la lista antes de dejar de discar. Default: CALL_MAX_ROUNDS (3). */
  maxRounds?: number;
  /** true: arranca la lista de cero (ronda 1, primer número) antes de discar. */
  resetRotation?: boolean;
  /** Archivo local a reproducir cuando atienden. Default: CALL_AUDIO_PATH. */
  audioPath?: string;
  /** URL remota del audio (mp3, wav, lo que entienda ffmpeg). Default: CALL_AUDIO_URL. */
  audioUrl?: string;
  /** Teclas que cierran la sesión. Default: CALL_DIGITS (1,2). */
  digits?: string[];
  /** Ventana de espera de tecla desde que termina el audio. Default: CALL_DIGIT_TIMEOUT_MS (30 s). */
  digitTimeoutMs?: number;
  /** Room de la llamada. Default: LIVEKIT_ROOM. */
  room?: string;
  /** URL a la que POSTear el resultado al terminar. Default: CALL_CALLBACK_URL. */
  callbackUrl?: string;
}

export interface SayOptions {
  /** URL remota del audio. Default: CALL_AUDIO_URL. */
  audioUrl?: string;
  /** Archivo local. Default: CALL_AUDIO_PATH. */
  audioPath?: string;
  /** Room donde reproducir. Default: LIVEKIT_ROOM. */
  room?: string;
  /** true: después de reproducir espera la tecla, como en una llamada. */
  waitForDigit?: boolean;
  digits?: string[];
  digitTimeoutMs?: number;
  callbackUrl?: string;
}

export interface SayResult {
  room: string;
  /** La tecla marcada, o null si no se esperó ninguna o no marcaron. */
  digit: string | null;
  durationMs: number;
  finishedAt: string;
  callbackStatus?: number | null;
}

export interface HangupResult {
  room: string;
  /** Identities de los participantes SIP que se sacaron del room. */
  hungUp: string[];
  /** Clave de rotación que se reinició, o 'all'. Ausente si no se pidió reiniciar. */
  rotationReset?: string;
}

/** Fin de evento: qué rotación reiniciar al cortar. */
export interface HangupRotationReset {
  /** La misma lista que se pasó en `to` al discar: de ahí sale la clave. */
  to?: string;
  /** Si al discar se usó `rotationKey`, va la misma. Manda sobre `to`. */
  rotationKey?: string;
}

export type CallOutcome = 'digit' | 'no-answer' | 'no-digit' | 'hangup' | 'exhausted';

export interface CallSessionResult {
  outcome: CallOutcome;
  answered: boolean;
  /**
   * La tecla marcada, o null si no marcó nada dentro de la ventana — atiendan o no.
   * Siempre presente: el consumidor lee `digit` sin preguntarse si la clave existe.
   */
  digit: string | null;
  /**
   * El número efectivamente discado. Con outcome 'exhausted' no se discó nada:
   * ahí `to` repite la lista recibida y `toIndex` es -1.
   */
  to: string;
  /** Su posición en la lista (base 0) y cuántos números tenía. */
  toIndex: number;
  toCount: number;
  /** Ronda de esta pasada (base 1) y tope aplicado. */
  round: number;
  maxRounds: number;
  /**
   * true cuando la campaña terminó y el cliente tiene que dejar de reintentar: en el
   * último intento de la última ronda, cuando alguien marcó una tecla (outcome 'digit')
   * y en 'exhausted'. El próximo request con la misma lista ya es una campaña nueva.
   */
  lastAttempt: boolean;
  room: string;
  sipCallId?: string;
  durationMs: number;
  finishedAt: string;
  reason?: string;
  /** Status HTTP del callback, o null si falló. Ausente si no había callbackUrl. */
  callbackStatus?: number | null;
}

/**
 * Orquesta una llamada saliente completa: disca, espera el answer, reproduce un audio
 * y resuelve con la tecla que marcó el usuario.
 *
 * El bot entra al room ANTES de discar, así no se pierde un dígito temprano (si marcan
 * durante el audio vale igual) ni el corte del otro lado.
 *
 * Ojo con el room: el STT mezcla todos los tracks remotos, así que va una llamada por
 * room. Para campañas, pasar un `room` distinto en cada sesión.
 */
@Injectable()
export class CallSessionService {
  private readonly logger = new Logger(CallSessionService.name);

  constructor(
    private readonly config: VoicebotConfig,
    private readonly livekit: LiveKitService,
    private readonly sip: SipService,
    private readonly audioLoader: AudioLoaderService,
    private readonly rotation: PhoneRotationService,
  ) {}

  /** Lead-in de silencio para que no se corte la primera sílaba. */
  private static readonly LEAD_IN_MS = 200;

  /** Tope para no dejar la respuesta colgada si el webhook no contesta. */
  private static readonly CALLBACK_TIMEOUT_MS = 10_000;

  /** Punto de extensión para los tests: inyectan un Room falso. */
  protected createRoom(): Room {
    return new Room();
  }

  /**
   * Corre la sesión y, si hay callbackUrl, POSTea el resultado antes de responder.
   * El callback nunca hace fallar la llamada: si no se pudo entregar queda en el log
   * y en `callbackStatus`.
   */
  async run(options: CallSessionOptions): Promise<CallSessionResult> {
    const result = await this.execute(options);
    const callbackUrl = options.callbackUrl ?? this.config.get<string>('CALL_CALLBACK_URL');
    if (!callbackUrl) return result;

    result.callbackStatus = await this.deliverCallback(callbackUrl, result);
    return result;
  }

  /**
   * Reproduce un audio en un room, sin discar. Sirve para repetirle el mensaje a quien
   * ya está en línea, y para probar un audio sin gastar una llamada.
   */
  async say(options: SayOptions): Promise<SayResult> {
    const startedAt = Date.now();
    const roomName = options.room ?? this.livekit.room;
    const audio = await this.resolveAudio(options);

    const room = await this.connectBot(roomName);
    const keypad = this.watchKeypad(room, this.resolveDigits(options));
    const prompt = await this.publishPrompt(room, audio);

    try {
      await prompt.play();
      const { digit } = options.waitForDigit
        ? await keypad.wait(this.resolveDigitTimeout(options))
        : { digit: undefined };

      this.logger.log(`Audio reproducido en ${roomName}${digit ? `, marcaron ${digit}` : ''}`);
      const result: SayResult = {
        room: roomName,
        digit: digit ?? null,
        durationMs: Date.now() - startedAt,
        finishedAt: new Date().toISOString(),
      };

      const callbackUrl = options.callbackUrl ?? this.config.get<string>('CALL_CALLBACK_URL');
      if (callbackUrl) result.callbackStatus = await this.deliverCallback(callbackUrl, result);
      return result;
    } finally {
      keypad.stop();
      await prompt.close();
      await room.disconnect().catch(() => undefined);
    }
  }

  /**
   * Corta la llamada sacando del room a los participantes SIP: el servicio SIP manda
   * el BYE. Sin `identity` corta todas las llamadas que haya en ese room.
   *
   * Es idempotente: si no queda ninguna, devuelve la lista vacía sin fallar.
   *
   * Con `resetRotation` además da por terminado el evento: las rondas de esa lista
   * vuelven a cero y el próximo evento arranca en el primer número, ronda 1. Sin `to`
   * ni `rotationKey` reinicia todas las rotaciones.
   */
  async hangup(
    roomName?: string,
    identity?: string,
    resetRotation?: HangupRotationReset,
  ): Promise<HangupResult> {
    const room = roomName ?? this.livekit.room;
    const participants = await this.livekit.rooms.listParticipants(room).catch((error: unknown) => {
      // Un room que ya no existe no es un error: la llamada está cortada igual.
      this.logger.warn(`No se pudo listar ${room}: ${(error as Error).message}`);
      return [];
    });

    const targets = participants
      .filter((participant) => participant.kind === ParticipantInfo_Kind.SIP)
      .filter((participant) => !identity || participant.identity === identity)
      .map((participant) => participant.identity);

    for (const target of targets) {
      await this.livekit.rooms.removeParticipant(room, target);
      this.logger.log(`Llamada cortada: ${target} fuera de ${room}`);
    }

    if (!resetRotation) return { room, hungUp: targets };

    // Misma clave que usa execute(): rotationKey, o la lista normalizada.
    const key = resetRotation.rotationKey ?? (resetRotation.to ? this.rotation.parse(resetRotation.to).join(',') : undefined);
    this.rotation.reset(key);
    this.logger.log(`Fin de evento: rotación ${key ?? '(todas)'} reiniciada`);
    return { room, hungUp: targets, rotationReset: key ?? 'all' };
  }

  private resolveDigits(options: { digits?: string[] }): string[] {
    return (
      options.digits ??
      this.config
        .get<string>('CALL_DIGITS', '1,2')
        .split(',')
        .map((digit) => digit.trim())
    );
  }

  private resolveDigitTimeout(options: { digitTimeoutMs?: number }): number {
    return options.digitTimeoutMs ?? Number(this.config.get<string>('CALL_DIGIT_TIMEOUT_MS', '30000'));
  }

  /**
   * Lo que venga en el request manda sobre los defaults del .env — incluido un
   * `audioPath` explícito, que antes quedaba pisado por CALL_AUDIO_URL.
   */
  private async resolveAudio(options: { audioUrl?: string; audioPath?: string }): Promise<PcmAudio> {
    if (options.audioUrl) return this.audioLoader.load({ url: options.audioUrl });
    if (options.audioPath) return this.audioLoader.load({ path: options.audioPath });

    const audioUrl = this.config.get<string>('CALL_AUDIO_URL');
    const audioPath = this.config.get<string>('CALL_AUDIO_PATH');
    if (!audioUrl && !audioPath) {
      throw new BadRequestException('Falta el audio: pasá audioUrl/audioPath, o configurá CALL_AUDIO_URL/CALL_AUDIO_PATH');
    }
    return this.audioLoader.load(audioUrl ? { url: audioUrl } : { path: audioPath });
  }

  private async connectBot(roomName: string): Promise<Room> {
    const room = this.createRoom();
    const token = await this.livekit.mintBotToken(`bot-${Date.now()}`, roomName);
    await room.connect(this.livekit.url, token, { autoSubscribe: true, dynacast: true });
    return room;
  }

  private async execute(options: CallSessionOptions): Promise<CallSessionResult> {
    const startedAt = Date.now();
    const numbers = this.rotation.parse(options.to);
    const rotationKey = options.rotationKey ?? numbers.join(',');
    const maxRounds = options.maxRounds ?? Number(this.config.get<string>('CALL_MAX_ROUNDS', '3'));
    if (options.resetRotation) this.rotation.reset(rotationKey);

    const target = this.rotation.next(numbers, { key: rotationKey, maxRounds });
    const roomName = options.room ?? this.livekit.room;

    // Se acabaron las rondas: cortamos acá, antes de bajar el audio y entrar al room.
    if (target.exhausted || target.number === null) {
      return {
        outcome: 'exhausted',
        answered: false,
        digit: null,
        to: options.to,
        toIndex: -1,
        toCount: target.total,
        round: target.round,
        maxRounds,
        lastAttempt: true,
        room: roomName,
        durationMs: Date.now() - startedAt,
        finishedAt: new Date().toISOString(),
        reason: `Se agotaron las ${maxRounds} ronda(s) sobre ${target.total} número(s)`,
      };
    }

    const digits = this.resolveDigits(options);
    const digitTimeoutMs = this.resolveDigitTimeout(options);
    const audio = await this.resolveAudio(options);

    const room = await this.connectBot(roomName);

    const keypad = this.watchKeypad(room, digits);
    const done = (
      result: Omit<
        CallSessionResult,
        | 'to'
        | 'toIndex'
        | 'toCount'
        | 'round'
        | 'maxRounds'
        | 'lastAttempt'
        | 'room'
        | 'durationMs'
        | 'finishedAt'
        | 'digit'
      > &
        Partial<Pick<CallSessionResult, 'digit'>>,
    ): CallSessionResult => ({
      ...result,
      digit: result.digit ?? null,
      to: target.number as string,
      toIndex: target.index,
      toCount: target.total,
      round: target.round,
      maxRounds,
      lastAttempt: target.lastAttempt,
      room: roomName,
      durationMs: Date.now() - startedAt,
      finishedAt: new Date().toISOString(),
    });

    // El track se publica ANTES de discar: así el participante SIP se suscribe al entrar
    // y no se pierde el arranque del prompt.
    const prompt = await this.publishPrompt(room, audio);

    try {
      const dial = await this.sip.dial(target.number as string, undefined, roomName);
      if (!dial.answered) {
        return done({ outcome: 'no-answer', answered: false, reason: dial.reason });
      }

      await prompt.play();
      const { digit, hungUp } = await keypad.wait(digitTimeoutMs);

      if (digit) {
        // Basta con que atienda y marque cualquiera de la lista: campaña cumplida.
        // Se libera el cursor para que el próximo evento arranque en el primer número.
        this.rotation.reset(rotationKey);
        this.logger.log(`${target.number} marcó ${digit} — campaña cumplida, cursor liberado`);
        return { ...done({ outcome: 'digit', answered: true, digit, sipCallId: dial.sipCallId }), lastAttempt: true };
      }
      if (hungUp) {
        this.logger.log(`${target.number} cortó antes de marcar`);
        return done({ outcome: 'hangup', answered: true, sipCallId: dial.sipCallId });
      }
      this.logger.log(`${target.number} no marcó nada en ${digitTimeoutMs} ms`);
      return done({ outcome: 'no-digit', answered: true, sipCallId: dial.sipCallId });
    } finally {
      keypad.stop();
      await prompt.close();
      await room.disconnect().catch(() => undefined);
    }
  }

  /**
   * Publica el track de audio (todavía en silencio) y devuelve el control para
   * reproducir el prompt cuando atiendan.
   */
  protected async publishPrompt(room: Room, audio: PcmAudio) {
    const source = new AudioSource(audio.sampleRate, audio.channels);
    const track = LocalAudioTrack.createAudioTrack('prompt', source);
    const publication = await room.localParticipant?.publishTrack(
      track,
      new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
    );

    const capture = async (chunk: { data: Int16Array; samplesPerChannel: number }) =>
      source.captureFrame(
        new AudioFrame(chunk.data, audio.sampleRate, audio.channels, chunk.samplesPerChannel),
      );

    return {
      async play(): Promise<void> {
        const leadIn = Math.floor((audio.sampleRate * CallSessionService.LEAD_IN_MS) / 1000);
        await capture({ data: new Int16Array(leadIn * audio.channels), samplesPerChannel: leadIn });
        for (const frame of toFrames(audio)) await capture(frame);
        await source.waitForPlayout();
      },
      async close(): Promise<void> {
        if (publication?.sid) {
          await room.localParticipant?.unpublishTrack(publication.sid).catch(() => undefined);
        }
        await source.close();
      },
    };
  }

  /** POSTea el resultado al webhook. Devuelve el status HTTP, o null si no llegó. */
  protected async deliverCallback(url: string, result: CallSessionResult | SayResult): Promise<number | null> {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(result),
        signal: AbortSignal.timeout(CallSessionService.CALLBACK_TIMEOUT_MS),
      });
      const level = response.ok ? 'log' : 'warn';
      const what = 'outcome' in result ? result.outcome : 'say';
      this.logger[level](`Callback a ${url}: HTTP ${response.status} (${what}${result.digit ? ' ' + result.digit : ''})`);
      return response.status;
    } catch (error) {
      this.logger.error(`Callback a ${url} falló: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Escucha las teclas desde que el bot entra al room: guarda la primera que interese
   * (aunque llegue mientras suena el audio) y detecta que el otro lado cortó.
   */
  private watchKeypad(room: Room, digits: string[]) {
    let pressed: string | undefined;
    let hungUp = false;
    let notify: (() => void) | undefined;

    const onDtmf = (_code: number, digit: string) => {
      if (pressed || !digits.includes(digit)) return;
      pressed = digit;
      notify?.();
    };
    const onLeft = () => {
      hungUp = true;
      notify?.();
    };

    room.on(RoomEvent.DtmfReceived, onDtmf);
    room.on(RoomEvent.ParticipantDisconnected, onLeft);

    return {
      async wait(timeoutMs: number): Promise<{ digit?: string; hungUp: boolean }> {
        if (!pressed && !hungUp) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, timeoutMs);
            notify = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
        return { digit: pressed, hungUp };
      },
      stop() {
        notify = undefined;
        room.off(RoomEvent.DtmfReceived, onDtmf);
        room.off(RoomEvent.ParticipantDisconnected, onLeft);
      },
    };
  }
}
