export interface PcmAudio {
  sampleRate: number;
  channels: number;
  samples: Int16Array;
}

export interface PcmChunk {
  data: Int16Array;
  samplesPerChannel: number;
}

/**
 * Lee un WAV PCM 16-bit. No resamplea: el sample rate del archivo es el que se publica
 * al room (LiveKit se encarga de adaptarlo al codec del SIP).
 */
export function decodeWav(buffer: Buffer): PcmAudio {
  const isRiff = buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF';
  if (!isRiff || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('El archivo no es un WAV: falta la cabecera RIFF/WAVE');
  }

  let fmt: { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number } | undefined;
  let data: Buffer | undefined;

  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = buffer.subarray(offset + 8, offset + 8 + size);

    if (id === 'fmt ' && body.length >= 16) {
      fmt = {
        audioFormat: body.readUInt16LE(0),
        channels: body.readUInt16LE(2),
        sampleRate: body.readUInt32LE(4),
        bitsPerSample: body.readUInt16LE(14),
      };
    } else if (id === 'data') {
      data = body;
    }

    offset += 8 + size + (size % 2); // los chunks se alinean a 2 bytes
  }

  if (!fmt || !data) throw new Error('WAV inválido: faltan los chunks fmt/data');
  if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) {
    throw new Error(
      `El WAV debe ser PCM 16-bit sin comprimir (llegó formato ${fmt.audioFormat}, ${fmt.bitsPerSample} bits)`,
    );
  }

  const samples = new Int16Array(Math.floor(data.length / 2));
  for (let i = 0; i < samples.length; i += 1) samples[i] = data.readInt16LE(i * 2);

  return { sampleRate: fmt.sampleRate, channels: fmt.channels, samples };
}

/**
 * Parte el PCM en frames de `frameMs` para empujarlos de a uno al AudioSource.
 *
 * Cada frame tiene que ser dueño de su propio ArrayBuffer: rtc-node marshalla el audio
 * con `new Uint8Array(frame.data.buffer)`, que ignora el byteOffset de la vista. Si acá
 * devolviéramos un `subarray()`, cada frame mandaría los primeros samples del archivo
 * entero una y otra vez. No cambiar por subarray "para ahorrar la copia".
 */
export function* toFrames(audio: PcmAudio, frameMs = 20): Generator<PcmChunk> {
  const samplesPerChannel = Math.floor((audio.sampleRate * frameMs) / 1000);
  const step = samplesPerChannel * audio.channels;

  for (let offset = 0; offset < audio.samples.length; offset += step) {
    // El último frame queda completado con silencio para no mandar un buffer corto.
    const data = new Int16Array(step);
    data.set(audio.samples.subarray(offset, offset + step));
    yield { data, samplesPerChannel };
  }
}
