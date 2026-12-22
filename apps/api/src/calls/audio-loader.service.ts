import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { BadGatewayException, BadRequestException, Injectable, Logger } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { PcmAudio, decodeWav } from './wav';

export interface AudioRef {
  /** Archivo local (WAV PCM16 o cualquier formato que entienda ffmpeg). */
  path?: string;
  /** URL remota; se descarga una vez y queda cacheada por URL. */
  url?: string;
}

const FETCH_TIMEOUT_MS = 30_000;
const MAX_BYTES = 25 * 1024 * 1024;

/**
 * Resuelve el audio del prompt desde un archivo o una URL y lo entrega como PCM16.
 * Un WAV PCM16 se usa tal cual; cualquier otro formato (MP3 de un TTS, por ejemplo)
 * pasa por ffmpeg y sale mono al sample rate de CALL_AUDIO_SAMPLE_RATE.
 */
@Injectable()
export class AudioLoaderService {
  private readonly logger = new Logger(AudioLoaderService.name);
  private readonly cache = new Map<string, PcmAudio>();

  constructor(private readonly config: VoicebotConfig) {}

  async load(ref: AudioRef): Promise<PcmAudio> {
    const key = ref.url ?? ref.path;
    if (!key) throw new BadRequestException('Falta el audio: pasá audioUrl o audioPath');

    const cached = this.cache.get(key);
    if (cached) return cached;

    const raw = ref.url ? await this.download(ref.url) : await readFile(ref.path as string);

    let audio: PcmAudio;
    try {
      audio = decodeWav(raw);
    } catch {
      // No es un WAV PCM16: que lo resuelva ffmpeg (mp3, ogg, wav de 24 bits, etc.).
      audio = await this.transcode(raw, key);
    }

    this.cache.set(key, audio);
    return audio;
  }

  /** Descarta el audio cacheado; útil cuando una URL firmada se renueva. */
  forget(key?: string): void {
    if (key) this.cache.delete(key);
    else this.cache.clear();
  }

  private async download(url: string): Promise<Buffer> {
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch((error: unknown) => {
      // Falla de red de verdad (DNS, timeout, conexión): eso sí es un 502.
      const detail = `No se pudo descargar el audio: ${(error as Error).message}`;
      this.logger.error(detail);
      throw new BadGatewayException(detail);
    });
    if (!response.ok) {
      const detail = `No se pudo descargar el audio: HTTP ${response.status} ${response.statusText} — ${url.slice(0, 120)}`;
      this.logger.error(detail);
      // Un 4xx del host del audio es un problema de la URL que nos pasaron, no del gateway.
      // Además importa que sea 4xx: Cloudflare tapa los 5xx del origin con su propia página
      // de error y el mensaje real no llega al cliente.
      throw response.status >= 400 && response.status < 500
        ? new BadRequestException(`${detail}. Si es una URL firmada, probablemente venció.`)
        : new BadGatewayException(detail);
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_BYTES) {
      throw new BadRequestException(`El audio pesa ${bytes.length} bytes: el máximo es ${MAX_BYTES}`);
    }

    this.logger.log(`Audio descargado: ${bytes.length} bytes (${response.headers.get('content-type') ?? 'sin tipo'})`);
    return bytes;
  }

  private transcode(input: Buffer, source: string): Promise<PcmAudio> {
    const sampleRate = Number(this.config.get<string>('CALL_AUDIO_SAMPLE_RATE', '16000'));
    const binary = this.config.get<string>('FFMPEG_PATH', 'ffmpeg');

    return new Promise<PcmAudio>((resolve, reject) => {
      const ffmpeg = spawn(binary, [
        '-hide_banner',
        '-loglevel', 'error',
        '-i', 'pipe:0',
        '-f', 's16le',
        '-acodec', 'pcm_s16le',
        '-ar', String(sampleRate),
        '-ac', '1',
        'pipe:1',
      ]);

      const chunks: Buffer[] = [];
      const errors: Buffer[] = [];
      ffmpeg.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      ffmpeg.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
      ffmpeg.stdin.on('error', () => undefined); // EPIPE si ffmpeg corta antes de leer todo

      ffmpeg.on('error', (error: NodeJS.ErrnoException) => {
        reject(
          error.code === 'ENOENT'
            ? new BadRequestException(
                `No encuentro ffmpeg (${binary}), necesario para convertir ${source}. ` +
                  'Instalalo, seteá FFMPEG_PATH, o pasá un WAV PCM 16-bit.',
              )
            : new BadGatewayException(`Falló ffmpeg: ${error.message}`),
        );
      });

      ffmpeg.on('close', (code) => {
        if (code !== 0) {
          const detail = Buffer.concat(errors).toString().trim() || `código ${code}`;
          reject(new BadRequestException(`ffmpeg no pudo convertir el audio: ${detail}`));
          return;
        }

        const pcm = Buffer.concat(chunks);
        const samples = new Int16Array(Math.floor(pcm.length / 2));
        for (let i = 0; i < samples.length; i += 1) samples[i] = pcm.readInt16LE(i * 2);

        const seconds = (samples.length / sampleRate).toFixed(1);
        this.logger.log(`Audio convertido con ffmpeg: ${seconds}s a ${sampleRate} Hz mono`);
        resolve({ sampleRate, channels: 1, samples });
      });

      ffmpeg.stdin.end(input);
    });
  }
}
