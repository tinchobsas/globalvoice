import { decodeWav, toFrames } from './wav';

/** Arma un WAV PCM16 mono en memoria. */
function buildWav(samples: number[], sampleRate = 8000): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((value, i) => data.writeInt16LE(value, i * 2));

  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); // PCM
  fmt.writeUInt16LE(1, 2); // mono
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE(sampleRate * 2, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14); // bits por sample

  const chunk = (id: string, body: Buffer) => {
    const header = Buffer.alloc(8);
    header.write(id, 0, 'ascii');
    header.writeUInt32LE(body.length, 4);
    return Buffer.concat([header, body]);
  };

  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), chunk('fmt ', fmt), chunk('data', data)]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

describe('decodeWav', () => {
  it('lee un PCM16 mono', () => {
    const audio = decodeWav(buildWav([0, 1000, -1000, 32767], 16000));
    expect(audio.sampleRate).toBe(16000);
    expect(audio.channels).toBe(1);
    expect(Array.from(audio.samples)).toEqual([0, 1000, -1000, 32767]);
  });

  it('rechaza lo que no es WAV', () => {
    expect(() => decodeWav(Buffer.from('no soy un wav'))).toThrow(/RIFF\/WAVE/);
  });

  it('rechaza un WAV que no sea PCM 16-bit', () => {
    const wav = buildWav([0, 0]);
    wav.writeUInt16LE(3, 20); // audioFormat = IEEE float
    expect(() => decodeWav(wav)).toThrow(/PCM 16-bit/);
  });
});

describe('toFrames', () => {
  it('parte en frames de 20 ms y rellena el último con silencio', () => {
    // 8 kHz → 160 samples por frame de 20 ms. Mandamos 1.5 frames.
    const audio = decodeWav(buildWav(new Array(240).fill(7), 8000));
    const frames = [...toFrames(audio, 20)];

    expect(frames).toHaveLength(2);
    expect(frames.every((frame) => frame.samplesPerChannel === 160)).toBe(true);
    expect(frames.every((frame) => frame.data.length === 160)).toBe(true);
    expect(frames[1].data[79]).toBe(7);
    expect(frames[1].data[80]).toBe(0); // relleno
  });

  it('cada frame es dueño de su ArrayBuffer', () => {
    // rtc-node marshalla con new Uint8Array(data.buffer): una vista con byteOffset > 0
    // haría que todos los frames manden el arranque del archivo. Ver comentario en toFrames.
    const audio = decodeWav(buildWav(Array.from({ length: 480 }, (_, i) => i), 8000));
    const frames = [...toFrames(audio, 20)];

    expect(frames).toHaveLength(3);
    for (const frame of frames) {
      expect(frame.data.byteOffset).toBe(0);
      expect(frame.data.buffer.byteLength).toBe(frame.data.byteLength);
    }
    expect(frames[1].data[0]).toBe(160); // el 2º frame arranca donde termina el 1º
  });
});
