import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { readSse } from './sse';

const TIMEOUT_MS = 30_000;
/** Sample rates que acepta t2a_v2. Si CALL_AUDIO_SAMPLE_RATE no está, ffmpeg resamplea igual. */
const SUPPORTED_RATES = [8000, 16000, 22050, 24000, 32000, 44100];

/**
 * TTS de MiniMax (/v1/t2a_v2): el mismo servicio que generaba los MP3 que hoy se pasan
 * por audioUrl a /calls. Se pide `output_format: hex` para recibir el audio en la
 * respuesta, sin una URL firmada que vence.
 */
@Injectable()
export class MinimaxTtsService {
  private readonly logger = new Logger(MinimaxTtsService.name);

  constructor(private readonly config: VoicebotConfig) {}

  /** Sample rate del PCM de stream(): el de las llamadas si t2a_v2 lo soporta. */
  get streamSampleRate(): number {
    const callRate = Number(this.config.get<string>('CALL_AUDIO_SAMPLE_RATE', '16000'));
    return SUPPORTED_RATES.includes(callRate) ? callRate : 16000;
  }

  /** Devuelve el MP3 mono listo para RoomSpeakerService.decode(). Lo usa el saludo pregrabado. */
  async synthesize(text: string, signal?: AbortSignal): Promise<Buffer> {
    const callRate = Number(this.config.get<string>('CALL_AUDIO_SAMPLE_RATE', '16000'));
    const startedAt = Date.now();
    const response = await this.request(
      text,
      { stream: false, audio_setting: { format: 'mp3', sample_rate: SUPPORTED_RATES.includes(callRate) ? callRate : 32000, bitrate: 128000, channel: 1 } },
      signal,
    );

    const raw = await response.text();
    if (!response.ok) {
      throw new BadGatewayException(`TTS respondió HTTP ${response.status}: ${raw.slice(0, 300)}`);
    }

    const json = JSON.parse(raw) as TtsEvent;
    this.checkStatus(json);
    if (!json.data?.audio) throw new BadGatewayException('TTS: la respuesta no trae audio');

    const audio = Buffer.from(json.data.audio, 'hex');
    this.logger.log(`TTS: ${audio.length} bytes en ${Date.now() - startedAt} ms`);
    return audio;
  }

  /**
   * El audio de a pedazos mientras se genera (stream: true), en PCM16 mono a
   * `streamSampleRate`: listo para mandar a LiveKit, sin pasar por ffmpeg. El primer pedazo
   * llega en ~1,5 s contra ~3 s del audio entero (docs/LATENCIA.md).
   *
   * El último evento (status 2) repite el audio completo: se ignora o sonaría dos veces.
   */
  async *stream(text: string, signal?: AbortSignal): AsyncGenerator<Int16Array> {
    const startedAt = Date.now();
    const response = await this.request(
      text,
      { stream: true, audio_setting: { format: 'pcm', sample_rate: this.streamSampleRate, channel: 1 } },
      signal,
    );
    if (!response.ok || !response.body) {
      throw new BadGatewayException(`TTS respondió HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }

    // Un pedazo puede terminar a mitad de un sample (2 bytes): el byte suelto pasa al siguiente.
    let carry: Buffer = Buffer.alloc(0);
    let bytes = 0;
    for await (const data of readSse(response.body)) {
      const json = JSON.parse(data) as TtsEvent;
      this.checkStatus(json);
      if (json.data?.status === 2 || !json.data?.audio) continue;

      const pcm = Buffer.concat([carry, Buffer.from(json.data.audio, 'hex')]);
      const usable = pcm.length - (pcm.length % 2);
      carry = pcm.subarray(usable);
      if (usable === 0) continue;
      bytes += usable;
      // Copia alineada: rtc-node necesita que cada frame sea dueño de su ArrayBuffer.
      const samples = new Int16Array(usable / 2);
      for (let i = 0; i < samples.length; i += 1) samples[i] = pcm.readInt16LE(i * 2);
      yield samples;
    }
    // Texto completo: recortado a 60 caracteres parecía que al TTS le llegaba la frase cortada.
    const seconds = bytes / 2 / this.streamSampleRate;
    this.logger.log(`TTS (stream): ${seconds.toFixed(2)} s de audio en ${Date.now() - startedAt} ms: "${text}"`);
  }

  private request(text: string, mode: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const baseUrl = this.config.get<string>('MINIMAX_BASE_URL', 'https://api.minimax.io/v1').replace(/\/+$/, '');
    const languageBoost = this.config.get<string>('MINIMAX_TTS_LANGUAGE');
    return fetch(`${baseUrl}/t2a_v2`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.getOrThrow<string>('MINIMAX_API_KEY')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: this.config.get<string>('MINIMAX_TTS_MODEL', 'speech-2.8-turbo'),
        text,
        output_format: 'hex',
        ...(languageBoost ? { language_boost: languageBoost } : {}),
        voice_setting: {
          voice_id: this.config.getOrThrow<string>('MINIMAX_TTS_VOICE_ID'),
          speed: Number(this.config.get<string>('MINIMAX_TTS_SPEED', '1')),
        },
        ...mode,
      }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    }).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      throw new BadGatewayException(`No se pudo llamar al TTS: ${(error as Error).message}`);
    });
  }

  private checkStatus(json: TtsEvent): void {
    if (json.base_resp?.status_code) {
      throw new BadGatewayException(
        `TTS: ${json.base_resp.status_code} ${json.base_resp.status_msg ?? ''} (trace ${json.trace_id ?? '-'})`.trim(),
      );
    }
  }
}

interface TtsEvent {
  data?: { audio?: string; status?: number };
  base_resp?: { status_code?: number; status_msg?: string };
  trace_id?: string;
}
