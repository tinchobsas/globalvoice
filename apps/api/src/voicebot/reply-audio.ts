import { PcmAudio } from '../calls/wav';

/**
 * Junta el texto que llega de a pedazos del LLM en oraciones, para mandar cada una al TTS
 * apenas se completa (docs/LATENCIA.md). Corta en . ! ? … seguidos de espacio o en un salto
 * de línea; "3.5" o "www.algo.com" no cortan porque no los sigue un espacio. Las oraciones de
 * menos de `minWords` palabras se juntan con la siguiente (si es la última, va sola): un "Sí."
 * suelto suena entrecortado, y en "Perfecto." o "Dale, sigamos." solos la voz del TTS a veces
 * agarra acento inglés (medido 2026-10-24). Lo que se junta es una sola oración para el TTS y
 * para ReplyAudio, así que el mapeo oración ↔ audio no cambia.
 * Si `truncated()` da true al terminar (se cortó el LLM a mitad de algo, ver untilForeignScript),
 * la oración a medias del final no se dice: solo hasta la última oración completa.
 */
export async function* splitSentences(deltas: AsyncIterable<string>, minWords = 4, truncated?: () => boolean): AsyncGenerator<string> {
  let pending = '';
  for await (const delta of deltas) {
    pending += delta;
    for (;;) {
      const boundary = /[.!?…]+["»)]?\s+|\n+/g;
      let cut = -1;
      let match: RegExpExecArray | null;
      while ((match = boundary.exec(pending))) {
        const end = match.index + match[0].length;
        if (wordCount(pending.slice(0, end)) >= minWords) {
          cut = end;
          break;
        }
      }
      if (cut < 0) break;
      const sentence = pending.slice(0, cut).trim();
      pending = pending.slice(cut);
      if (sentence) yield sentence;
    }
  }
  const rest = pending.trim();
  if (!rest) return;
  if (!truncated?.()) {
    yield rest;
    return;
  }
  let complete = 0;
  for (const match of rest.matchAll(/[.!?…]+["»)]?(?=\s|$)/g)) complete = match.index + match[0].length;
  if (complete > 0) yield rest.slice(0, complete).trim();
}

function wordCount(text: string): number {
  return text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
}

/**
 * Empieza a consumir `source` ya y guarda lo que llega; quien itere después lo recibe en
 * orden, esperando lo que falte. Sirve para lanzar el TTS de la oración siguiente mientras
 * todavía se escribe el audio de la anterior, sin perder el orden.
 */
export function eager<T>(source: AsyncIterable<T>): AsyncIterable<T> {
  const items: T[] = [];
  let finished = false;
  let failure: unknown;
  let wake: (() => void) | undefined;
  void (async () => {
    try {
      for await (const item of source) {
        items.push(item);
        wake?.();
      }
    } catch (error) {
      failure = error ?? new Error('falló el stream');
    } finally {
      finished = true;
      wake?.();
    }
  })();
  return {
    async *[Symbol.asyncIterator]() {
      let i = 0;
      for (;;) {
        while (i < items.length) yield items[i++];
        if (failure) throw failure;
        if (finished) return;
        await new Promise<void>((resolve) => (wake = resolve));
        wake = undefined;
      }
    },
  };
}

interface Segment {
  text: string;
  /** Rango de samples (por canal) de esta oración dentro del audio de la respuesta. */
  start: number;
  end: number;
}

/**
 * El audio de una respuesta mientras se genera: el TTS escribe al final y la reproducción
 * lee desde cualquier punto, esperando lo que falta. Leer desde un punto es lo que permite
 * retomar tras un corte por ruido sin volver a generar nada. Recuerda qué oración ocupa qué
 * tramo, para guardar en el historial solo lo que el usuario llegó a oír.
 */
export class ReplyAudio {
  private readonly chunks: Int16Array[] = [];
  private readonly segments: Segment[] = [];
  private readonly waiters = new Set<() => void>();
  /** Samples (por canal) escritos hasta ahora. */
  total = 0;
  done = false;
  error?: Error;

  constructor(readonly sampleRate: number) {}

  /** Una respuesta que ya está completa (el saludo pregrabado). */
  static complete(text: string, audio: PcmAudio): ReplyAudio {
    const reply = new ReplyAudio(audio.sampleRate);
    reply.append(audio.channels === 1 ? audio.samples : toMono(audio));
    reply.endSegment(text, 0);
    reply.finish();
    return reply;
  }

  append(samples: Int16Array): void {
    if (samples.length === 0) return;
    this.chunks.push(samples);
    this.total += samples.length;
    this.wake();
  }

  /** La oración `text` es el audio desde `start` hasta lo escrito ahora. */
  endSegment(text: string, start: number): void {
    this.segments.push({ text, start, end: this.total });
  }

  finish(error?: Error): void {
    this.done = true;
    this.error = error;
    this.wake();
  }

  /** Todo el texto que ya tiene audio. */
  get text(): string {
    return this.segments.map((s) => s.text).join(' ');
  }

  /** Espera a que haya audio para reproducir, a que termine sin nada o a `signal`. */
  async waitForAudio(signal: AbortSignal): Promise<void> {
    while (this.total === 0 && !this.done && !signal.aborted) await this.changed(signal);
  }

  /** El audio desde el sample `from`, siguiendo lo que se vaya escribiendo hasta finish(). */
  async *read(from: number, signal: AbortSignal): AsyncGenerator<Int16Array> {
    let index = 0;
    let chunkStart = 0;
    let position = from;
    for (;;) {
      while (index < this.chunks.length) {
        const chunk = this.chunks[index];
        const chunkEnd = chunkStart + chunk.length;
        if (position < chunkEnd) {
          yield chunk.slice(position - chunkStart); // copia: buffer propio para rtc-node
          position = chunkEnd;
        }
        chunkStart = chunkEnd;
        index += 1;
      }
      if (this.done || signal.aborted) return;
      await this.changed(signal);
    }
  }

  /**
   * Lo que se oyó tras `played` samples: las oraciones completas y la parte proporcional
   * de la que estaba sonando, cortada en palabra y con "…" para que el LLM vea el corte.
   */
  heardText(played: number): string {
    const parts: string[] = [];
    for (const segment of this.segments) {
      if (played >= segment.end) {
        parts.push(segment.text);
        continue;
      }
      if (played > segment.start) {
        const ratio = (played - segment.start) / Math.max(1, segment.end - segment.start);
        parts.push(truncateSpoken(segment.text, ratio));
      }
      break;
    }
    const text = parts.join(' ');
    return played >= this.total && this.done ? text : text.endsWith('…') ? text : `${text}…`;
  }

  private changed(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener('abort', done);
        this.waiters.delete(done);
        resolve();
      };
      this.waiters.add(done);
      signal.addEventListener('abort', done);
    });
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }
}

/**
 * La parte de un texto que se llegó a oír, cortada en una palabra entera y con "…"
 * para que el LLM vea que lo interrumpieron. Proporción de texto ≈ proporción de audio.
 */
export function truncateSpoken(answer: string, playedRatio: number): string {
  if (playedRatio >= 1) return answer;
  const cut = answer.slice(0, Math.round(answer.length * playedRatio));
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function toMono(audio: PcmAudio): Int16Array {
  const out = new Int16Array(Math.floor(audio.samples.length / audio.channels));
  for (let i = 0; i < out.length; i += 1) out[i] = audio.samples[i * audio.channels];
  return out;
}
