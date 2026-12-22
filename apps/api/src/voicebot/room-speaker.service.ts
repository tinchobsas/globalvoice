import { spawn } from 'node:child_process';
import { Injectable, Logger } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { PcmAudio, decodeWav } from '../calls/wav';

/**
 * Convierte el audio del TTS (MP3) a PCM para reproducirlo en LiveKit. Lo usa el saludo
 * pregrabado; las respuestas ya llegan en PCM del TTS en streaming y las reproduce
 * BotVoiceService (docs/LATENCIA.md).
 */
@Injectable()
export class RoomSpeakerService {
  private readonly logger = new Logger(RoomSpeakerService.name);

  constructor(private readonly config: VoicebotConfig) {}

  /** MP3 (o lo que entienda ffmpeg) → PCM16 mono a CALL_AUDIO_SAMPLE_RATE. Un WAV PCM16 pasa directo. */
  async decode(raw: Buffer): Promise<PcmAudio> {
    try {
      return decodeWav(raw);
    } catch {
      return this.transcode(raw);
    }
  }

  private transcode(input: Buffer): Promise<PcmAudio> {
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

      ffmpeg.on('error', (error: NodeJS.ErrnoException) =>
        reject(
          new Error(
            error.code === 'ENOENT'
              ? `No encuentro ffmpeg (${binary}): instalalo o seteá FFMPEG_PATH`
              : `Falló ffmpeg: ${error.message}`,
          ),
        ),
      );

      ffmpeg.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`ffmpeg no pudo convertir el audio del TTS: ${Buffer.concat(errors).toString().trim() || `código ${code}`}`));
          return;
        }
        const pcm = Buffer.concat(chunks);
        const samples = new Int16Array(Math.floor(pcm.length / 2));
        for (let i = 0; i < samples.length; i += 1) samples[i] = pcm.readInt16LE(i * 2);

        this.logger.log(`TTS convertido: ${(samples.length / sampleRate).toFixed(1)}s a ${sampleRate} Hz mono`);
        resolve({ sampleRate, channels: 1, samples });
      });

      ffmpeg.stdin.end(input);
    });
  }
}
