import { ThinkFilter } from './voice-llm.service';
import { eager, ReplyAudio, splitSentences } from './reply-audio';
import { readSse } from './sse';

async function* from<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('ThinkFilter', () => {
  const run = (chunks: string[]) => {
    const filter = new ThinkFilter();
    return chunks.map((c) => filter.push(c)).join('') + filter.flush();
  };

  it('saca el <think> aunque los tags lleguen partidos entre chunks', () => {
    expect(run(['<thi', 'nk>razono un rato</th', 'ink>\n\nHola, ', '¿qué tal?'])).toBe('\n\nHola, ¿qué tal?');
  });

  it('deja pasar un "<" que no era un tag', () => {
    expect(run(['3 <', ' 5 y listo'])).toBe('3 < 5 y listo');
  });

  it('descarta un <think> que nunca se cerró', () => {
    expect(run(['<think>razonando sin parar'])).toBe('');
  });
});

describe('splitSentences', () => {
  it('corta en cada oración a medida que llega el texto', async () => {
    const sentences = await collect(splitSentences(from(['La capital de Austr', 'alia es Canberra. Queda en el ', 'sudeste del país.'])));
    expect(sentences).toEqual(['La capital de Australia es Canberra.', 'Queda en el sudeste del país.']);
  });

  it('no corta en números ni direcciones, y junta las oraciones muy cortas', async () => {
    const sentences = await collect(splitSentences(from(['Sí. Cuesta 3.5 pesos en www.algo.com. ', '¡Listo!'])));
    expect(sentences).toEqual(['Sí. Cuesta 3.5 pesos en www.algo.com.', '¡Listo!']);
  });

  it('una oración de menos de 4 palabras no va sola al TTS: se pega a la siguiente', async () => {
    const sentences = await collect(splitSentences(from(['Dale, sigamos. ¿En qué', ' estabas trabajando? Perfecto. ', 'El mate ayuda a despertarse.'])));
    expect(sentences).toEqual(['Dale, sigamos. ¿En qué estabas trabajando?', 'Perfecto. El mate ayuda a despertarse.']);
  });

  it('si se cortó el LLM, la oración a medias del final no se dice (aunque lo completo sea corto)', async () => {
    expect(await collect(splitSentences(from(['¡Hola! Qué bueno que te']), 4, () => true))).toEqual(['¡Hola!']);
    expect(await collect(splitSentences(from(['Qué bueno que te']), 4, () => true))).toEqual([]);
    expect(await collect(splitSentences(from(['Te cuento cómo se hace. Bien.']), 4, () => true))).toEqual(['Te cuento cómo se hace.', 'Bien.']);
  });

  it('si la corta es la última, va sola', async () => {
    const sentences = await collect(splitSentences(from(['Te cuento cómo se hace eso. ', '¡Dale!'])));
    expect(sentences).toEqual(['Te cuento cómo se hace eso.', '¡Dale!']);
  });
});

describe('eager', () => {
  it('consume la fuente enseguida y entrega en orden a quien llega después', async () => {
    const started: string[] = [];
    async function* source(name: string) {
      started.push(name);
      yield `${name}1`;
      yield `${name}2`;
    }
    const a = eager(source('a'));
    const b = eager(source('b'));
    await tick();
    expect(started).toEqual(['a', 'b']); // las dos arrancaron sin que nadie las lea
    expect([...(await collect(a)), ...(await collect(b))]).toEqual(['a1', 'a2', 'b1', 'b2']);
  });

  it('propaga el error de la fuente', async () => {
    async function* failing() {
      yield 1;
      throw new Error('TTS caído');
    }
    await expect(collect(eager(failing()))).rejects.toThrow('TTS caído');
  });
});

describe('ReplyAudio', () => {
  it('se puede leer desde cualquier punto mientras se sigue escribiendo', async () => {
    const audio = new ReplyAudio(16000);
    audio.append(Int16Array.from([1, 2, 3, 4]));
    const reading = collect(audio.read(2, new AbortController().signal));
    await tick();
    audio.append(Int16Array.from([5, 6]));
    audio.finish();
    const chunks = await reading;
    expect(chunks.flatMap((c) => [...c])).toEqual([3, 4, 5, 6]);
  });

  it('lo oído: oraciones enteras y la parte de la que sonaba', () => {
    const audio = new ReplyAudio(16000);
    audio.append(new Int16Array(100));
    audio.endSegment('Hola, ¿cómo estás?', 0);
    audio.append(new Int16Array(100));
    audio.endSegment('Te cuento una cosa importante.', 100);
    audio.finish();

    expect(audio.text).toBe('Hola, ¿cómo estás? Te cuento una cosa importante.');
    expect(audio.heardText(200)).toBe(audio.text);
    expect(audio.heardText(150)).toBe('Hola, ¿cómo estás? Te cuento una…');
    expect(audio.heardText(100)).toBe('Hola, ¿cómo estás?…');
  });

  it('waitForAudio vuelve con el primer audio o si termina vacío', async () => {
    const signal = new AbortController().signal;
    const audio = new ReplyAudio(16000);
    const waiting = audio.waitForAudio(signal);
    audio.append(new Int16Array(10));
    await expect(waiting).resolves.toBeUndefined();

    const empty = new ReplyAudio(16000);
    const waitingEmpty = empty.waitForAudio(signal);
    empty.finish();
    await expect(waitingEmpty).resolves.toBeUndefined();
  });
});

describe('readSse', () => {
  it('arma los eventos aunque lleguen partidos entre chunks de red', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of ['data: {"a":', '1}\n\ndata: {"a":2}\r\n\r\nda', 'ta: [DONE]\n\n']) controller.enqueue(encoder.encode(part));
        controller.close();
      },
    });
    expect(await collect(readSse(body))).toEqual(['{"a":1}', '{"a":2}', '[DONE]']);
  });
});
