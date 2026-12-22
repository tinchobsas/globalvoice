import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { decodeWav } from '../calls/wav';

const TIMEOUT_MS = 10_000;
const HEALTH_TIMEOUT_MS = 2000;

/**
 * TTS de Piper (C66): un servidor HTTP de piper-tts (`python -m piper.http_server`) en el mismo
 * host que el voicebot. `POST {PIPER_URL}/synthesize` devuelve un WAV entero (Piper no entrega de
 * a pedazos), PCM16 mono a la tasa de la voz (22 050 Hz en las "high"); acá se remuestrea a la de
 * la llamada.
 */
@Injectable()
export class PiperTtsService {
  private readonly logger = new Logger(PiperTtsService.name);

  constructor(private readonly config: VoicebotConfig) {}

  /** PCM16 mono a `sampleRate`. */
  async synthesizePcm(text: string, sampleRate: number, signal?: AbortSignal): Promise<Int16Array> {
    const startedAt = Date.now();
    const response = await fetch(`${this.baseUrl()}/synthesize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text,
        voice: this.config.get<string>('PIPER_VOICE', 'es_AR-daniela-high'),
        length_scale: this.number('PIPER_LENGTH_SCALE', 1),
        noise_scale: this.number('PIPER_NOISE_SCALE', 0.8),
        noise_w_scale: this.number('PIPER_NOISE_W_SCALE', 1),
      }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    }).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      throw new BadGatewayException(`No se pudo llamar a Piper: ${(error as Error).message}`);
    });

    const raw = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      throw new BadGatewayException(`Piper respondió HTTP ${response.status}: ${raw.toString('utf8').slice(0, 300)}`);
    }
    let wav;
    try {
      wav = decodeWav(raw);
    } catch (error) {
      throw new BadGatewayException(`Piper: la respuesta no es un WAV válido (${(error as Error).message})`);
    }
    const mono = wav.channels === 1 ? wav.samples : downmix(wav.samples, wav.channels);
    const pcm = resample(mono, wav.sampleRate, sampleRate);
    this.logger.log(`TTS Piper: ${(pcm.length / sampleRate).toFixed(2)} s de audio en ${Date.now() - startedAt} ms: "${text}"`);
    return pcm;
  }

  /** Para /health: el servidor contesta `GET /info`. */
  async available(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl()}/info`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
      return response.ok;
    } catch {
      return false;
    }
  }

  private baseUrl(): string {
    return this.config.getOrThrow<string>('PIPER_URL').replace(/\/+$/, '');
  }

  private number(key: string, fallback: number): number {
    const value = Number(this.config.get<string>(key, String(fallback)));
    return Number.isFinite(value) ? value : fallback;
  }
}

function downmix(samples: Int16Array, channels: number): Int16Array {
  const out = new Int16Array(Math.floor(samples.length / channels));
  for (let i = 0; i < out.length; i += 1) {
    let sum = 0;
    for (let c = 0; c < channels; c += 1) sum += samples[i * channels + c];
    out[i] = Math.round(sum / channels);
  }
  return out;
}

/** Cruces por cero de la sinc a cada lado: más = filtro más empinado y más cuentas. */
const SINC_ZEROS = 16;

/**
 * Remuestreo con sinc enventanada (Hann). Al bajar de tasa filtra lo que supera la nueva
 * Nyquist (de 22 050 a 16 000, todo arriba de 8 kHz), que con interpolación lineal volvería
 * como ruido metálico.
 */
export function resample(input: Int16Array, from: number, to: number): Int16Array {
  if (from === to) return input.slice();
  const ratio = to / from;
  const out = new Int16Array(Math.floor(input.length * ratio));
  const cutoff = Math.min(1, ratio) * 0.95; // fracción de la Nyquist de entrada
  const width = SINC_ZEROS / cutoff; // media ventana, en samples de entrada

  for (let i = 0; i < out.length; i += 1) {
    const t = i / ratio;
    const first = Math.max(0, Math.ceil(t - width));
    const last = Math.min(input.length - 1, Math.floor(t + width));
    let sum = 0;
    let weights = 0;
    for (let k = first; k <= last; k += 1) {
      const x = t - k;
      const window = 0.5 + 0.5 * Math.cos((Math.PI * x) / width);
      const arg = Math.PI * cutoff * x;
      const w = (x === 0 ? 1 : Math.sin(arg) / arg) * window;
      sum += input[k] * w;
      weights += w;
    }
    const value = weights === 0 ? 0 : sum / weights;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(value)));
  }
  return out;
}
