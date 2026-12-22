import { Injectable, Logger } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { ElevenLabsTtsService } from './elevenlabs-tts.service';
import { MinimaxTtsService } from './minimax-tts.service';
import { PiperTtsService } from './piper-tts.service';
import { speakable } from './speech-text';

export type TtsProvider = 'minimax' | 'piper' | 'elevenlabs';

/** Las claves que definen cómo suena el TTS: si cambia una, los pregrabados se generan de nuevo. */
export const TTS_VOICE_KEYS = [
  'GLOBALVOICE_TTS_PROVIDER',
  'MINIMAX_TTS_MODEL',
  'MINIMAX_TTS_VOICE_ID',
  'MINIMAX_TTS_SPEED',
  'MINIMAX_TTS_LANGUAGE',
  'PIPER_VOICE',
  'PIPER_LENGTH_SCALE',
  'PIPER_NOISE_SCALE',
  'PIPER_NOISE_W_SCALE',
  'ELEVENLABS_MODEL',
  'ELEVENLABS_VOICE_ID',
  'ELEVENLABS_LANGUAGE',
  'ELEVENLABS_STABILITY',
  'ELEVENLABS_SIMILARITY',
  'ELEVENLABS_SPEED',
];

export function ttsProvider(config: VoicebotConfig): TtsProvider {
  const value = config.get<string>('GLOBALVOICE_TTS_PROVIDER', 'minimax').trim().toLowerCase();
  return value === 'piper' || value === 'elevenlabs' ? value : 'minimax';
}

/** Extensión de los pregrabados: WAV con Piper y ElevenLabs (PCM), MP3 con MiniMax. */
export function ttsFileExtension(config: VoicebotConfig): 'wav' | 'mp3' {
  return ttsProvider(config) === 'minimax' ? 'mp3' : 'wav';
}

/**
 * Lo que define cómo suena, para identificar los pregrabados. Con minimax queda igual que antes
 * de C66, así los audios ya grabados siguen sirviendo.
 */
export function ttsVoiceKey(config: VoicebotConfig): string {
  if (ttsProvider(config) === 'elevenlabs') {
    return [
      'elevenlabs',
      config.get<string>('ELEVENLABS_MODEL', 'eleven_flash_v2_5'),
      config.get<string>('ELEVENLABS_VOICE_ID', ''),
      config.get<string>('ELEVENLABS_LANGUAGE', 'es'),
      config.get<string>('ELEVENLABS_STABILITY', ''),
      config.get<string>('ELEVENLABS_SIMILARITY', ''),
      config.get<string>('ELEVENLABS_SPEED', ''),
    ].join('|');
  }
  if (ttsProvider(config) === 'piper') {
    return [
      'piper',
      config.get<string>('PIPER_VOICE', 'es_AR-daniela-high'),
      config.get<string>('PIPER_LENGTH_SCALE', '1'),
      config.get<string>('PIPER_NOISE_SCALE', '0.8'),
      config.get<string>('PIPER_NOISE_W_SCALE', '1'),
    ].join('|');
  }
  return [
    config.get<string>('MINIMAX_TTS_MODEL', ''),
    config.get<string>('MINIMAX_TTS_VOICE_ID', ''),
    config.get<string>('MINIMAX_TTS_SPEED', '1'),
    config.get<string>('MINIMAX_TTS_LANGUAGE', ''),
  ].join('|');
}

/**
 * El TTS del voicebot (C66, C74): MiniMax, Piper o ElevenLabs según GLOBALVOICE_TTS_PROVIDER, leído
 * en cada pedido (caliente). Con Piper o ElevenLabs, si falla antes de dar audio y hay
 * MINIMAX_TTS_VOICE_ID, esa oración sale por MiniMax.
 */
@Injectable()
export class TtsService {
  private readonly logger = new Logger(TtsService.name);

  constructor(
    private readonly config: VoicebotConfig,
    private readonly minimax: MinimaxTtsService,
    private readonly piper: PiperTtsService,
    private readonly elevenlabs: ElevenLabsTtsService,
  ) {}

  get provider(): TtsProvider {
    return ttsProvider(this.config);
  }

  /**
   * Tasa del PCM de stream(). La misma para los dos proveedores (la de MiniMax), así el respaldo
   * a mitad de una llamada no cambia la tasa que ya tiene la voz del bot.
   */
  get streamSampleRate(): number {
    return this.minimax.streamSampleRate;
  }

  async *stream(original: string, signal?: AbortSignal): AsyncGenerator<Int16Array> {
    // Sin marcas de formato (`**`, `_`, viñetas): la voz las leía en voz alta (speech-text.ts).
    const text = speakable(original);
    // Un texto vacío o de espacios no suena: Piper respondía 500 y MiniMax 0 s en ~800 ms (C69).
    if (!text.trim()) return;
    if (this.provider === 'minimax') {
      yield* this.minimax.stream(text, signal);
      return;
    }
    if (this.provider === 'elevenlabs') {
      yield* this.elevenlabsStream(text, signal);
      return;
    }
    // Piper entrega el audio recién cuando terminó: si falla, todavía no salió nada.
    let pcm: Int16Array;
    try {
      pcm = await this.piper.synthesizePcm(text, this.streamSampleRate, signal);
    } catch (error) {
      if (signal?.aborted || !this.canFallBack()) throw error;
      this.logger.warn(`Piper no respondió (${(error as Error).message}): la oración sale por MiniMax`);
      yield* this.minimax.stream(text, signal);
      return;
    }
    // De a 100 ms; slice copia: rtc-node necesita que cada pedazo sea dueño de su ArrayBuffer.
    const step = Math.max(1, Math.floor(this.streamSampleRate / 10));
    for (let offset = 0; offset < pcm.length; offset += step) yield pcm.slice(offset, offset + step);
  }

  /** ElevenLabs con respaldo de MiniMax mientras no haya salido audio; después, el error sigue. */
  private async *elevenlabsStream(text: string, signal?: AbortSignal): AsyncGenerator<Int16Array> {
    let started = false;
    try {
      for await (const chunk of this.elevenlabs.stream(text, this.streamSampleRate, signal)) {
        started = true;
        yield chunk;
      }
    } catch (error) {
      if (started || signal?.aborted || !this.canFallBack()) throw error;
      this.logger.warn(`ElevenLabs no respondió (${(error as Error).message}): la oración sale por MiniMax`);
      yield* this.minimax.stream(text, signal);
    }
  }

  /**
   * El audio entero para un pregrabado: MP3 de MiniMax o WAV PCM16 de Piper o ElevenLabs a
   * CALL_AUDIO_SAMPLE_RATE (RoomSpeakerService.decode entiende los dos). Sin respaldo: el archivo
   * queda guardado con la voz de Piper como nombre y no puede tener la de MiniMax adentro. Si falla,
   * el que lo pidió lo dice en vivo (stream, que sí tiene respaldo).
   */
  async synthesize(original: string, signal?: AbortSignal): Promise<Buffer> {
    const text = speakable(original);
    if (this.provider === 'minimax') return this.minimax.synthesize(text, signal);
    if (this.provider === 'elevenlabs') {
      const wanted = Number(this.config.get<string>('CALL_AUDIO_SAMPLE_RATE', '16000')) || 16000;
      const { pcm, rate: got } = await this.elevenlabs.synthesizePcm(text, wanted, signal);
      return encodeWav(pcm, got);
    }
    const rate = Number(this.config.get<string>('CALL_AUDIO_SAMPLE_RATE', '16000')) || 16000;
    return encodeWav(await this.piper.synthesizePcm(text, rate, signal), rate);
  }

  /** Extensión del archivo pregrabado según el proveedor. */
  get fileExtension(): string {
    return ttsFileExtension(this.config);
  }

  /** Para /health: null si el proveedor no es Piper. */
  async piperUp(): Promise<boolean | null> {
    return this.provider === 'piper' ? this.piper.available() : null;
  }

  private canFallBack(): boolean {
    return Boolean(this.config.get<string>('MINIMAX_TTS_VOICE_ID') && this.config.get<string>('MINIMAX_API_KEY'));
  }
}

/** WAV PCM16 mono. */
export function encodeWav(samples: Int16Array, sampleRate: number): Buffer {
  const data = samples.length * 2;
  const wav = Buffer.alloc(44 + data);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + data, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(data, 40);
  for (let i = 0; i < samples.length; i += 1) wav.writeInt16LE(samples[i], 44 + i * 2);
  return wav;
}
