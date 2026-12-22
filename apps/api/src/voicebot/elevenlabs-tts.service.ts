import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';

const TIMEOUT_MS = 30_000;
/**
 * 429 = demasiados pedidos a la vez para el plan (el Free admite pocos): se reintenta con espera
 * creciente. Pasa sobre todo al pregrabar varios textos juntos; en una llamada, con dos oraciones.
 */
const RETRY_DELAYS_MS = [400, 1000, 2500, 5000];
/** Tasas de `output_format=pcm_<tasa>`; fuera de estas se pide 16 kHz. */
const SUPPORTED_RATES = [8000, 16000, 22050, 24000, 44100];

/**
 * TTS de ElevenLabs (C74): `POST /v1/text-to-speech/{voz}/stream` con `output_format=pcm_<tasa>`,
 * que devuelve PCM16 mono crudo de a pedazos mientras se genera. Sin ffmpeg ni remuestreo.
 * La key va en `xi-api-key` y nunca se loguea.
 */
@Injectable()
export class ElevenLabsTtsService {
  private readonly logger = new Logger(ElevenLabsTtsService.name);

  constructor(private readonly config: VoicebotConfig) {}

  /** El audio de a pedazos, en PCM16 mono a `sampleRate` (si ElevenLabs la ofrece; si no, 16 kHz). */
  async *stream(text: string, sampleRate: number, signal?: AbortSignal): AsyncGenerator<Int16Array> {
    const rate = SUPPORTED_RATES.includes(sampleRate) ? sampleRate : 16000;
    const startedAt = Date.now();
    let response = await this.request(text, rate, signal);
    for (const delay of RETRY_DELAYS_MS) {
      if (response.status !== 429) break;
      await response.text().catch(() => undefined);
      await sleep(delay, signal);
      response = await this.request(text, rate, signal);
    }
    if (!response.ok || !response.body) {
      throw new BadGatewayException(`ElevenLabs respondió HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    // Un pedazo puede terminar a mitad de un sample (2 bytes): el byte suelto pasa al siguiente.
    let carry: Buffer = Buffer.alloc(0);
    let bytes = 0;
    let first = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      const pcm = Buffer.concat([carry, Buffer.from(chunk)]);
      const usable = pcm.length - (pcm.length % 2);
      carry = pcm.subarray(usable);
      if (usable === 0) continue;
      if (!first) first = Date.now() - startedAt;
      bytes += usable;
      // Copia alineada: rtc-node necesita que cada frame sea dueño de su ArrayBuffer.
      const samples = new Int16Array(usable / 2);
      for (let i = 0; i < samples.length; i += 1) samples[i] = pcm.readInt16LE(i * 2);
      yield samples;
    }
    const seconds = bytes / 2 / rate;
    this.logger.log(
      `TTS ElevenLabs: ${seconds.toFixed(2)} s de audio, primer audio ${first} ms, total ${Date.now() - startedAt} ms: "${text}"`,
    );
  }

  /** El audio entero (para los pregrabados). */
  async synthesizePcm(text: string, sampleRate: number, signal?: AbortSignal): Promise<{ pcm: Int16Array; rate: number }> {
    const rate = SUPPORTED_RATES.includes(sampleRate) ? sampleRate : 16000;
    const chunks: Int16Array[] = [];
    for await (const chunk of this.stream(text, rate, signal)) chunks.push(chunk);
    const pcm = new Int16Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      pcm.set(chunk, offset);
      offset += chunk.length;
    }
    return { pcm, rate };
  }

  private request(text: string, rate: number, signal?: AbortSignal): Promise<Response> {
    const baseUrl = this.config.get<string>('ELEVENLABS_BASE_URL', 'https://api.elevenlabs.io').replace(/\/+$/, '');
    const voice = encodeURIComponent(this.config.getOrThrow<string>('ELEVENLABS_VOICE_ID').trim());
    // `auto`: sin language_code (que detecte el idioma; algunos modelos no lo aceptan).
    const language = this.config.get<string>('ELEVENLABS_LANGUAGE', 'es').trim();
    const settings: Record<string, number> = {};
    for (const [key, field] of [
      ['ELEVENLABS_STABILITY', 'stability'],
      ['ELEVENLABS_SIMILARITY', 'similarity_boost'],
      ['ELEVENLABS_SPEED', 'speed'],
    ] as const) {
      const raw = this.config.get<string>(key, '').trim();
      if (raw !== '' && Number.isFinite(Number(raw))) settings[field] = Number(raw);
    }
    return fetch(`${baseUrl}/v1/text-to-speech/${voice}/stream?output_format=pcm_${rate}`, {
      method: 'POST',
      headers: {
        'xi-api-key': this.config.getOrThrow<string>('ELEVENLABS_API_KEY'),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        text,
        model_id: this.config.get<string>('ELEVENLABS_MODEL', 'eleven_flash_v2_5'),
        ...(language && language.toLowerCase() !== 'auto' ? { language_code: language } : {}),
        ...(Object.keys(settings).length ? { voice_settings: settings } : {}),
      }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    }).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      throw new BadGatewayException(`No se pudo llamar a ElevenLabs: ${(error as Error).message}`);
    });
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });
}
