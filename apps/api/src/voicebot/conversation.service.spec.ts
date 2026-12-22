import { fakeConfig } from '../config/testing';
import { TranscriptEvent } from './transcript-event';
import { BotReply, ConversationService, truncateSpoken, VoiceRoute } from './conversation.service';
import { BotVoiceService, PlayOptions } from './bot-voice.service';
import { VoiceLlmService, stripThinking } from './voice-llm.service';
import { TtsService } from './tts.service';
import { GreetingService } from './greeting.service';
import { VoiceTurnClient } from './globalbot/voice-turn.client';

/** Lo que devuelve el `speak` falso: cuánto del audio sonó, en proporción. */
interface SpeakResult {
  interrupted: boolean;
  playedRatio: number;
}

/** Cada oración del TTS falso dura 1 s (16000 samples): más que el mínimo "oído" de 300 ms. */
const SENTENCE_SAMPLES = 16000;

const event = (text: string): TranscriptEvent => ({
  text,
  start: 0,
  end: 1.2,
  language: 'es',
  timestamp: '2026-10-01T16:53:01.123456+00:00',
});


/** Las respuestas y los cortes salen por los ganchos de ConversationService (antes, el WebSocket de DA9). */
type Hooks = { emitReply: (reply: BotReply) => void; emitInterrupted: (event: { room: string; listenRoom: string }) => void };
class TestConversation extends ConversationService {
  constructor(
    private readonly hooks: Hooks,
    ...args: ConstructorParameters<typeof ConversationService>
  ) {
    super(...args);
  }
  protected replied(reply: BotReply): void {
    this.hooks.emitReply(reply);
  }
  protected interrupted(route: VoiceRoute): void {
    this.hooks.emitInterrupted({ room: route.speak, listenRoom: route.listen });
  }
}

function build(env: Record<string, string> = {}) {
  const config = fakeConfig(env);
  // El LLM y el TTS en streaming se simulan sobre `complete` y `synthesize`, así los tests
  // siguen verificando qué se le pidió a cada uno.
  const complete = jest.fn(async (messages: { content: string }[], _signal?: AbortSignal) => `respuesta a ${messages.at(-1)?.content}`);
  const synthesize = jest.fn(async (_text: string, _signal?: AbortSignal) => Buffer.from('mp3'));
  const llm = {
    async *stream(messages: { content: string }[], signal?: AbortSignal) {
      yield await complete(messages, signal);
    },
  };
  const tts = {
    streamSampleRate: 16000,
    async *stream(text: string, signal?: AbortSignal) {
      await synthesize(text, signal);
      yield new Int16Array(SENTENCE_SAMPLES);
    },
  };
  let speaking: (() => void) | undefined;
  /** Cuánto del audio "sonó" cuando el usuario corta al bot. */
  let heardRatio = 0.5;
  const speak = jest.fn(
    (_room: string, _audio?: unknown, signal?: AbortSignal) =>
      new Promise<SpeakResult>((resolve) => {
        speaking = () => resolve({ interrupted: false, playedRatio: 1 });
        signal?.addEventListener('abort', () => resolve({ interrupted: true, playedRatio: heardRatio }));
      }),
  );
  const emitReply = jest.fn();
  const emitInterrupted = jest.fn();
  /** Textos fijos pregrabados (el aviso de ruido, C58). */
  const literal = jest.fn(async (_text: string) => ({ sampleRate: 16000, channels: 1, samples: new Int16Array(800) }));
  // La voz falsa junta el audio que le llega y se lo pasa a `speak`, que decide cuándo termina.
  const voice = {
    async play(room: string, chunks: AsyncIterable<Int16Array>, options: PlayOptions) {
      const parts: Int16Array[] = [];
      for await (const chunk of chunks) parts.push(chunk);
      const samples = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
      parts.reduce((at, p) => (samples.set(p, at), at + p.length), 0);
      options.onStart?.();
      const result = await speak(room, { sampleRate: options.sampleRate, channels: 1, samples }, options.signal);
      return { interrupted: result.interrupted, playedSamples: Math.round(result.playedRatio * samples.length) };
    },
  };

  const service = new TestConversation(
    { emitReply, emitInterrupted },
    config,
    llm as unknown as VoiceLlmService,
    tts as unknown as TtsService,
    voice as unknown as BotVoiceService,
    // Modo local (sin GLOBALBOT_URL): el canal de voz con pci no se usa; ver conversation.globalbot.spec.ts.
    { onLate: jest.fn() } as unknown as VoiceTurnClient,
    { literal } as unknown as GreetingService,
  );
  return {
    service,
    complete,
    synthesize,
    speak,
    emitReply,
    emitInterrupted,
    literal,
    finishSpeaking: () => speaking?.(),
    setHeardRatio: (ratio: number) => {
      heardRatio = ratio;
    },
  };
}

/** Deja correr las promesas encadenadas hasta que el bot empieza a hablar. */
const same = { listen: 'demo', speak: 'demo' };
const split = { listen: 'escucha', speak: 'habla' };

/** El pipeline (generadores, colas) da varias vueltas antes de llegar a la voz. */
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

describe('ConversationService', () => {
  it('transcripción → LLM → TTS → audio en el room', async () => {
    const { service, complete, synthesize, speak, emitReply, finishSpeaking } = build();

    expect(service.enqueue(same, event('hola'))).toBe(true);
    await flush();
    finishSpeaking();
    await service.idle('demo');

    expect(complete).toHaveBeenCalledWith([{ role: 'user', content: 'hola' }], expect.any(AbortSignal));
    expect(synthesize).toHaveBeenCalledWith('respuesta a hola', expect.any(AbortSignal));
    expect(speak).toHaveBeenCalledWith('demo', expect.objectContaining({ sampleRate: 16000 }), expect.any(AbortSignal));
    expect(emitReply).toHaveBeenCalledWith(expect.objectContaining({ room: 'demo', listenRoom: 'demo', text: 'respuesta a hola', inReplyTo: 'hola' }));
  });

  it('escucha en un room y habla en otro, sin descartar por eco', async () => {
    const { service, complete, speak, emitReply, finishSpeaking } = build({ GLOBALVOICE_BARGE_IN: 'false' });

    service.enqueue(split, event('hola'));
    await flush();
    expect(speak).toHaveBeenCalledWith('habla', expect.anything(), expect.any(AbortSignal));
    expect(emitReply).toHaveBeenCalledWith(expect.objectContaining({ room: 'habla', listenRoom: 'escucha' }));

    // Con rooms separados el bot no se escucha a sí mismo: lo que llega mientras habla vale.
    expect(service.enqueue(split, event('otra cosa'))).toBe(true);
    finishSpeaking();
    await flush();
    finishSpeaking();
    await service.idle('escucha');
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('lleva el historial por room y respeta el tope de turnos', async () => {
    const { service, complete, speak } = build({ GLOBALVOICE_HISTORY_TURNS: '1' });
    speak.mockImplementation(async () => ({ interrupted: false, playedRatio: 1 }));

    for (const text of ['uno', 'dos', 'tres']) {
      service.enqueue(same, event(text));
      await service.idle('demo');
    }

    expect(complete).toHaveBeenLastCalledWith([
      { role: 'user', content: 'dos' },
      { role: 'assistant', content: 'respuesta a dos' },
      { role: 'user', content: 'tres' },
    ], expect.any(AbortSignal));

    service.reset('demo');
    service.enqueue(same, event('cuatro'));
    await service.idle('demo');
    expect(complete).toHaveBeenLastCalledWith([{ role: 'user', content: 'cuatro' }], expect.any(AbortSignal));
  });

  it('junta en un solo turno lo que llegó mientras el bot estaba ocupado', async () => {
    const { service, complete, finishSpeaking } = build({ GLOBALVOICE_BARGE_IN: 'false' });
    const settled: string[] = [];

    service.enqueue(split, event('hola'), () => settled.push('hola'));
    await flush();
    service.enqueue(split, event('y me está faltando un poco de'), () => settled.push('a'));
    service.enqueue(split, event('tiempo para terminar'), () => settled.push('b'));
    expect(settled).toEqual([]); // el primer turno sigue hablando

    finishSpeaking();
    await flush();
    expect(settled).toEqual(['hola']);
    finishSpeaking();
    await service.idle('escucha');

    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete).toHaveBeenLastCalledWith([
      { role: 'user', content: 'hola' },
      { role: 'assistant', content: 'respuesta a hola' },
      { role: 'user', content: 'y me está faltando un poco de tiempo para terminar' },
    ], expect.any(AbortSignal));
    expect(settled).toEqual(['hola', 'a', 'b']);
  });

  it('con GLOBALVOICE_TURN_DEBOUNCE_MS espera la pausa y junta una frase cortada', async () => {
    jest.useFakeTimers();
    try {
      const { service, complete, speak } = build({ GLOBALVOICE_TURN_DEBOUNCE_MS: '800' });
      speak.mockImplementation(async () => ({ interrupted: false, playedRatio: 1 }));

      service.enqueue(split, event('y me está faltando un poco de'));
      jest.advanceTimersByTime(500);
      service.enqueue(split, event('tiempo'));
      jest.advanceTimersByTime(500);
      expect(complete).not.toHaveBeenCalled(); // la segunda parte reinició la espera

      jest.advanceTimersByTime(300);
      await service.idle('escucha');
      expect(complete).toHaveBeenCalledWith([{ role: 'user', content: 'y me está faltando un poco de tiempo' }], expect.any(AbortSignal));
    } finally {
      jest.useRealTimers();
    }
  });

  it('avisa el fin del turno aunque falle el LLM, y no avisa lo descartado', async () => {
    const { service, complete } = build();
    const onSettled = jest.fn();

    expect(service.enqueue(same, event('  '), onSettled)).toBe(false);
    complete.mockRejectedValueOnce(new Error('LLM caído'));
    service.enqueue(same, event('falla'), onSettled);
    await service.idle('demo');

    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('ignora el texto vacío y sobrevive a un error del LLM', async () => {
    const { service, complete, speak } = build({});
    speak.mockImplementation(async () => ({ interrupted: false, playedRatio: 1 }));

    expect(service.enqueue(same, event('   '))).toBe(false);

    complete.mockRejectedValueOnce(new Error('LLM caído'));
    service.enqueue(same, event('falla'));
    service.enqueue(same, event('anda'));
    await service.idle('demo');

    expect(speak).toHaveBeenCalledTimes(1);
  });
});

describe('ConversationService: el LLM degenera (caracteres no latinos)', () => {
  it('caso real (2026-10-24): "¡Hola! Qué bueno que te。生活" → dice solo "¡Hola!" y corta el LLM', async () => {
    const { service, complete, synthesize, emitReply, finishSpeaking } = build();
    complete.mockResolvedValueOnce('¡Hola! Qué bueno que te。生活');

    service.enqueue(same, event('hola'));
    await flush();
    finishSpeaking();
    await service.idle('demo');

    expect(complete).toHaveBeenCalledTimes(1); // quedó una oración completa: no se reintenta
    expect(synthesize.mock.calls.map(([text]) => text)).toEqual(['¡Hola!']);
    expect(complete.mock.calls[0][1]?.aborted).toBe(true); // se cerró la conexión al LLM
    expect(emitReply).toHaveBeenLastCalledWith(expect.objectContaining({ text: '¡Hola!' }));
  });

  it('si no queda ninguna oración completa, le pide la respuesta una sola vez más', async () => {
    const { service, complete, synthesize, finishSpeaking } = build();
    complete.mockResolvedValueOnce('Qué bueno que te。生活').mockResolvedValueOnce('Todo bien por acá, ¿y vos cómo andás?');

    service.enqueue(same, event('hola'));
    await flush();
    finishSpeaking();
    await service.idle('demo');

    expect(complete).toHaveBeenCalledTimes(2);
    expect(synthesize.mock.calls.map(([text]) => text)).toEqual(['Todo bien por acá, ¿y vos cómo andás?']);
  });

  it('el reintento es uno solo: si vuelve a degenerar, no dice nada', async () => {
    const { service, complete, synthesize } = build();
    complete.mockResolvedValue('Привет, как дела');

    service.enqueue(same, event('hola'));
    await flush();
    await service.idle('demo');

    expect(complete).toHaveBeenCalledTimes(2);
    expect(synthesize).not.toHaveBeenCalled();
  });
});

describe('ConversationService: interrupción (barge-in)', () => {
  it('si el usuario habla mientras el bot habla, lo calla y guarda solo lo que se oyó', async () => {
    const { service, complete, speak, emitInterrupted, finishSpeaking, setHeardRatio } = build();
    setHeardRatio(0.5);
    complete.mockResolvedValueOnce('uno dos tres cuatro');
    const settled: string[] = [];

    service.enqueue(split, event('contame algo'), () => settled.push('contame'));
    await flush();
    expect(speak).toHaveBeenCalledTimes(1);

    service.enqueue(split, event('pará, otra cosa'), () => settled.push('para'));
    await flush();
    expect(emitInterrupted).toHaveBeenCalledWith({ room: 'habla', listenRoom: 'escucha' });
    expect(settled).toEqual(['contame']); // el turno cortado igual se dio por respondido

    finishSpeaking();
    await service.idle('escucha');
    expect(complete).toHaveBeenLastCalledWith(
      [
        { role: 'user', content: 'contame algo' },
        { role: 'assistant', content: 'uno dos…' },
        { role: 'user', content: 'pará, otra cosa' },
      ],
      expect.any(AbortSignal),
    );
    expect(settled).toEqual(['contame', 'para']);
  });

  it('una tecla (C57, modo local) entra como el dígito en texto y calla al bot aunque sea una sola palabra', async () => {
    const { service, complete, speak, emitInterrupted, finishSpeaking } = build({ GLOBALVOICE_BARGE_IN_MIN_WORDS: '2' });
    complete.mockResolvedValueOnce('uno dos tres cuatro');

    service.enqueue(split, event('contame algo'));
    await flush();
    expect(speak).toHaveBeenCalledTimes(1);

    expect(service.dtmf(split, '5')).toBe(true);
    await flush();
    expect(emitInterrupted).toHaveBeenCalledWith({ room: 'habla', listenRoom: 'escucha' });

    finishSpeaking();
    await service.idle('escucha');
    expect(complete).toHaveBeenLastCalledWith([expect.anything(), expect.anything(), { role: 'user', content: '5' }], expect.any(AbortSignal));
  });

  it('si el bot todavía pensaba, aborta el LLM y rehace el turno con todo junto', async () => {
    const { service, complete, speak, finishSpeaking } = build();
    complete.mockImplementationOnce(
      (_messages: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    const onSettled = jest.fn();

    service.enqueue(split, event('quiero saber'), onSettled);
    service.enqueue(split, event('el horario de mañana'), onSettled);
    await flush();
    finishSpeaking();
    await service.idle('escucha');

    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete).toHaveBeenLastCalledWith(
      [{ role: 'user', content: 'quiero saber el horario de mañana' }],
      expect.any(AbortSignal),
    );
    expect(speak).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(2); // ack de los dos, una sola vez
  });

  it('cortado antes de que se oiga nada: no queda en el historial, se rehace el turno', async () => {
    const { service, complete, finishSpeaking, setHeardRatio } = build();
    setHeardRatio(0);

    service.enqueue(split, event('contame algo'));
    await flush();
    service.enqueue(split, event('mejor otra cosa'));
    await flush();
    finishSpeaking();
    await service.idle('escucha');

    expect(complete).toHaveBeenLastCalledWith(
      [{ role: 'user', content: 'contame algo mejor otra cosa' }],
      expect.any(AbortSignal),
    );
  });

  it('un "ajá" no lo corta (GLOBALVOICE_BARGE_IN_MIN_WORDS=2), ni nada con GLOBALVOICE_BARGE_IN=false', async () => {
    for (const env of [{}, { GLOBALVOICE_BARGE_IN: 'false' }] as Record<string, string>[]) {
      const { service, emitInterrupted, finishSpeaking } = build(env);
      service.enqueue(split, event('contame algo'));
      await flush();
      service.enqueue(split, event(Object.keys(env).length ? 'pará, otra cosa' : 'ajá'));
      await flush();
      expect(emitInterrupted).not.toHaveBeenCalled();
      finishSpeaking();
      await flush();
      finishSpeaking();
      await service.idle('escucha');
    }
  });
});

describe('ConversationService: señales de voz del VAD', () => {
  /** Un LLM que contesta cuando el test quiere. */
  function deferLlm(complete: jest.Mock) {
    let answer: ((text: string) => void) | undefined;
    complete.mockImplementationOnce(() => new Promise<string>((resolve) => (answer = resolve)));
    return (text: string) => answer?.(text);
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('si el usuario sigue hablando GLOBALVOICE_BARGE_IN_SPEECH_MS, el bot se calla sin esperar la transcripción', async () => {
    const { service, speak, emitInterrupted, finishSpeaking } = build({ GLOBALVOICE_BARGE_IN_SPEECH_MS: '40' });
    /** Cómo terminó el audio del bot, o 'sonando' si sigue. */
    const outcome = () => Promise.race([speak.mock.results[0].value as Promise<SpeakResult>, sleep(5).then(() => 'sonando')]);

    service.enqueue(split, event('contame algo'));
    await flush();
    service.speechSignal(split, 'speech_started');
    await flush();
    expect(await outcome()).toBe('sonando'); // todavía puede ser un ruido

    await sleep(70);
    expect(await outcome()).toEqual(expect.objectContaining({ interrupted: true }));
    // "(interrumpido)" recién cuando se confirma que habló (llega su texto), no por la señal sola.
    expect(emitInterrupted).not.toHaveBeenCalled();
    // Orden del STT: speech_ended sale antes de transcribir esa frase.
    service.speechSignal(split, 'speech_ended');
    service.enqueue(split, event('tengo otra pregunta'));
    await flush();
    expect(emitInterrupted).toHaveBeenCalledWith({ room: 'habla', listenRoom: 'escucha' });
    finishSpeaking();
    await service.idle('escucha');
  });

  describe('retomar tras un corte por ruido', () => {
    const env = {
      GLOBALVOICE_BARGE_IN_SPEECH_MS: '20',
      GLOBALVOICE_TRANSCRIPT_WAIT_MS: '30',
      GLOBALVOICE_RESUME_REWIND_MS: '0',
    };

    /** El bot arranca a contestar y una señal de voz sostenida lo calla a la mitad. */
    async function cutBySignal(extra: Record<string, string> = {}) {
      const built = build({ ...env, ...extra });
      built.setHeardRatio(0.5);
      built.service.enqueue(split, event('contame algo'));
      await flush();
      built.service.speechSignal(split, 'speech_started');
      await sleep(40);
      return built;
    }

    it('si no llega transcripción, retoma desde donde lo cortaron y guarda la respuesta entera', async () => {
      const { service, complete, speak, emitInterrupted, finishSpeaking } = await cutBySignal();

      service.speechSignal(split, 'speech_ended');
      await sleep(60);
      expect(speak).toHaveBeenCalledTimes(2);
      const resumed = speak.mock.calls[1][1] as { samples: Int16Array };
      expect(resumed.samples.length).toBe(SENTENCE_SAMPLES / 2); // la segunda mitad
      expect(emitInterrupted).not.toHaveBeenCalled();

      finishSpeaking();
      await service.idle('escucha');
      service.enqueue(split, event('gracias'));
      await flush();
      expect(complete).toHaveBeenLastCalledWith(
        [
          { role: 'user', content: 'contame algo' },
          { role: 'assistant', content: 'respuesta a contame algo' },
          { role: 'user', content: 'gracias' },
        ],
        expect.any(AbortSignal),
      );
      finishSpeaking();
      await service.idle('escucha');
    });

    it('si llega lo que dijo el usuario, la interrupción queda y responde a eso', async () => {
      const { service, complete, speak, emitInterrupted, finishSpeaking } = await cutBySignal();

      service.speechSignal(split, 'speech_ended');
      service.enqueue(split, event('pará, otra cosa'));
      await flush();
      expect(emitInterrupted).toHaveBeenCalled();

      finishSpeaking();
      await service.idle('escucha');
      expect(speak).toHaveBeenCalledTimes(2); // la cortada y la nueva, sin retomar
      expect(complete).toHaveBeenLastCalledWith(
        [
          { role: 'user', content: 'contame algo' },
          { role: 'assistant', content: 'respuesta a…' },
          { role: 'user', content: 'pará, otra cosa' },
        ],
        expect.any(AbortSignal),
      );
    });

    it('C58: agotadas las retomas, si otra vez era ruido dice el aviso entero (nada lo corta) y lo nuevo va después', async () => {
      const { service, complete, speak, literal, finishSpeaking } = await cutBySignal({ GLOBALVOICE_MAX_RESUMES: '1', GLOBALVOICE_NOISE_TEXT: 'Hay mucho ruido.' });
      service.speechSignal(split, 'speech_ended');
      await sleep(60);
      expect(speak).toHaveBeenCalledTimes(2); // la única retoma
      service.speechSignal(split, 'speech_started');
      await sleep(40);
      service.speechSignal(split, 'speech_ended');
      await sleep(60);
      expect(literal).toHaveBeenCalledWith('Hay mucho ruido.');
      expect(speak).toHaveBeenCalledTimes(3); // el aviso

      // Mientras suena el aviso, ni la señal ni una frase lo cortan.
      service.speechSignal(split, 'speech_started');
      await sleep(40);
      service.enqueue(split, event('pará, otra cosa'));
      await flush();
      expect((speak.mock.calls[2][2] as AbortSignal).aborted).toBe(false);
      expect(speak).toHaveBeenCalledTimes(3);
      expect(complete).toHaveBeenCalledTimes(1);

      service.speechSignal(split, 'speech_ended');
      finishSpeaking(); // terminó el aviso
      for (let i = 0; i < 100 && speak.mock.calls.length < 4; i++) await sleep(5);
      expect(speak).toHaveBeenCalledTimes(4);
      finishSpeaking(); // la respuesta a lo nuevo
      await service.idle('escucha');
      const messages = complete.mock.calls.at(-1)![0] as { role: string; content: string }[];
      expect(messages.at(-1)).toEqual({ role: 'user', content: 'pará, otra cosa' });
      expect(messages.some((m) => m.content.includes('ruido'))).toBe(false); // el aviso no va al historial
    });

    it('respeta GLOBALVOICE_MAX_RESUMES', async () => {
      const { service, speak, emitInterrupted } = await cutBySignal({ GLOBALVOICE_MAX_RESUMES: '0' });

      service.speechSignal(split, 'speech_ended');
      await sleep(60);
      await service.idle('escucha');
      expect(speak).toHaveBeenCalledTimes(1);
      expect(emitInterrupted).toHaveBeenCalled();
    });
  });

  it('por defecto obedece al VAD: con speech_started el bot se calla en el acto', async () => {
    const { service, speak, finishSpeaking } = build();

    service.enqueue(split, event('contame algo'));
    await flush();
    service.speechSignal(split, 'speech_started');

    await expect(speak.mock.results[0].value).resolves.toEqual(expect.objectContaining({ interrupted: true }));
    service.speechSignal(split, 'speech_ended');
    service.enqueue(split, event('tengo otra pregunta'));
    finishSpeaking();
    await flush();
    finishSpeaking();
    await service.idle('escucha');
  });

  it('un ruido corto (speech_ended antes del umbral) no corta al bot', async () => {
    const { service, emitInterrupted, speak, finishSpeaking } = build({ GLOBALVOICE_BARGE_IN_SPEECH_MS: '40' });

    service.enqueue(split, event('contame algo'));
    await flush();
    service.speechSignal(split, 'speech_started');
    await sleep(10);
    service.speechSignal(split, 'speech_ended');
    await sleep(70);

    expect(emitInterrupted).not.toHaveBeenCalled();
    finishSpeaking();
    await service.idle('escucha');
    expect(speak).toHaveBeenCalledTimes(1);
  });

  it('no pisa al usuario: si sigue hablando, espera y rehace la respuesta con todo junto', async () => {
    const { service, complete, speak, finishSpeaking } = build();
    const answer = deferLlm(complete);

    service.enqueue(split, event('quiero saber'));
    await flush();
    service.speechSignal(split, 'speech_started'); // sigue hablando mientras el bot piensa
    answer('respuesta a medias');
    await flush();
    expect(speak).not.toHaveBeenCalled(); // tiene la respuesta, pero no la dice

    service.speechSignal(split, 'speech_ended');
    await flush();
    expect(speak).not.toHaveBeenCalled(); // la transcripción viene en camino

    service.enqueue(split, event('el horario de mañana'));
    await flush();
    finishSpeaking();
    await service.idle('escucha');

    expect(speak).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenLastCalledWith(
      [{ role: 'user', content: 'quiero saber el horario de mañana' }],
      expect.any(AbortSignal),
    );
  });

  it('si era ruido (no llega transcripción) dice la respuesta que ya tenía', async () => {
    const { service, complete, speak, emitReply, finishSpeaking } = build({ GLOBALVOICE_TRANSCRIPT_WAIT_MS: '30' });
    const answer = deferLlm(complete);

    service.enqueue(split, event('hola'));
    await flush();
    service.speechSignal(split, 'speech_started');
    answer('hola, ¿qué tal?');
    await flush();
    service.speechSignal(split, 'speech_ended');
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(speak).toHaveBeenCalledTimes(1);
    expect(emitReply).toHaveBeenCalledWith(expect.objectContaining({ text: 'hola, ¿qué tal?' }));
    expect(complete).toHaveBeenCalledTimes(1);
    finishSpeaking();
    await service.idle('escucha');
  });

  it('no arranca un turno mientras el usuario habla: junta la frase cortada', async () => {
    const { service, complete, finishSpeaking } = build();

    service.speechSignal(split, 'speech_started');
    service.enqueue(split, event('y me está faltando un poco de')); // la parte anterior a la pausa
    await flush();
    expect(complete).not.toHaveBeenCalled();

    service.speechSignal(split, 'speech_ended');
    service.enqueue(split, event('tiempo'));
    await flush();
    finishSpeaking();
    await service.idle('escucha');

    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(
      [{ role: 'user', content: 'y me está faltando un poco de tiempo' }],
      expect.any(AbortSignal),
    );
  });

  describe('orden de los eventos del worker del stt (el VAD no espera a Whisper)', () => {
    it('dos frases terminadas antes de su texto: no arranca con la primera, espera la segunda', async () => {
      const { service, complete, finishSpeaking } = build();

      service.speechSignal(split, 'speech_started');
      service.speechSignal(split, 'speech_ended'); // frase A
      service.speechSignal(split, 'speech_started');
      service.speechSignal(split, 'speech_ended'); // frase B
      service.enqueue(split, event('necesito turno')); // llega el texto de A
      await flush();
      expect(complete).not.toHaveBeenCalled(); // falta el de B

      service.enqueue(split, event('para el martes'));
      await flush();
      finishSpeaking();
      await service.idle('escucha');
      expect(complete).toHaveBeenCalledTimes(1);
      expect(complete).toHaveBeenCalledWith([{ role: 'user', content: 'necesito turno para el martes' }], expect.any(AbortSignal));
    });

    it('si el texto de una frase no llega (ruido descartado), la espera vence igual', async () => {
      const { service, complete, finishSpeaking } = build({ GLOBALVOICE_TRANSCRIPT_WAIT_MS: '30' });

      service.speechSignal(split, 'speech_started');
      service.speechSignal(split, 'speech_ended'); // A
      service.speechSignal(split, 'speech_started');
      service.speechSignal(split, 'speech_ended'); // B: era ruido, nunca llega texto
      service.enqueue(split, event('hola'));
      await flush();
      expect(complete).not.toHaveBeenCalled();

      await sleep(60);
      expect(complete).toHaveBeenCalledWith([{ role: 'user', content: 'hola' }], expect.any(AbortSignal));
      finishSpeaking();
      await service.idle('escucha');

      // Vencida la espera, la cuenta vuelve a cero: la próxima frase no hereda la de B.
      service.enqueue(split, event('otra'));
      await flush();
      expect(complete).toHaveBeenCalledTimes(2);
      finishSpeaking();
      await service.idle('escucha');
    });

    it('el texto atrasado de una frase vieja, mientras el bot habla, lo interrumpe como cualquier frase', async () => {
      const { service, emitInterrupted, finishSpeaking } = build();

      service.enqueue(split, event('contame algo'));
      await flush();
      service.speechSignal(split, 'speech_started'); // el bot se calla por la señal
      service.enqueue(split, event('pará un segundo')); // el texto llega antes del speech_ended
      await flush();
      expect(emitInterrupted).toHaveBeenCalled();
      service.speechSignal(split, 'speech_ended');
      service.enqueue(split, event('y otra cosa'));
      await flush();
      finishSpeaking();
      await service.idle('escucha');
    });
  });

});

describe('ConversationService: saludo inicial', () => {
  const greeting = async () => ({
    text: 'Buenas tardes, soy tu asistente personal.',
    audio: { sampleRate: 16000, channels: 1, samples: new Int16Array(SENTENCE_SAMPLES) },
  });

  it('saluda en el room de habla, lo deja en el historial y después responde lo dicho mientras tanto', async () => {
    const { service, complete, speak, emitReply, finishSpeaking } = build({ GLOBALVOICE_BARGE_IN: 'false' });

    expect(service.greet(split, greeting)).toBe(true);
    await flush();
    expect(speak).toHaveBeenCalledWith('habla', expect.anything(), expect.any(AbortSignal));
    expect(emitReply).toHaveBeenCalledWith(
      expect.objectContaining({ room: 'habla', listenRoom: 'escucha', text: 'Buenas tardes, soy tu asistente personal.' }),
    );
    expect(service.greet(split, greeting)).toBe(false); // ya hay un turno en curso

    service.enqueue(split, event('hola'));
    finishSpeaking();
    await flush();
    finishSpeaking();
    await service.idle('escucha');

    expect(complete).toHaveBeenCalledWith(
      [
        { role: 'assistant', content: 'Buenas tardes, soy tu asistente personal.' },
        { role: 'user', content: 'hola' },
      ],
      expect.any(AbortSignal),
    );
  });

  it('el saludo también se puede interrumpir', async () => {
    const { service, emitInterrupted, finishSpeaking } = build();

    service.greet(split, greeting);
    await flush();
    service.enqueue(split, event('tengo una consulta'));
    await flush();
    expect(emitInterrupted).toHaveBeenCalled();

    finishSpeaking();
    await service.idle('escucha');
  });
});

describe('ConversationService: fin de la charla (colgaron)', () => {
  it('corta al bot, avisa lo pendiente, no rehace el turno y la próxima charla arranca de cero', async () => {
    const { service, complete, speak } = build({ GLOBALVOICE_BARGE_IN: 'false' });
    const settled = jest.fn();

    service.enqueue(same, event('hola'), settled);
    await flush();
    expect(speak).toHaveBeenCalledTimes(1); // hablando
    const signal = speak.mock.calls[0][2] as AbortSignal;

    service.end('demo');
    await flush();
    expect(signal.aborted).toBe(true);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1); // no se rehízo

    speak.mockImplementation(async () => ({ interrupted: false, playedRatio: 1 }));
    service.enqueue(same, event('otra llamada'));
    await service.idle('demo');
    expect(complete).toHaveBeenLastCalledWith([{ role: 'user', content: 'otra llamada' }], expect.any(AbortSignal));
  });

  it('en un room sin charla no hace nada', () => {
    const { service } = build();
    expect(() => service.end('nada')).not.toThrow();
  });
});

describe('truncateSpoken', () => {
  it('corta en una palabra entera y marca el corte', () => {
    expect(truncateSpoken('uno dos tres cuatro', 0.5)).toBe('uno dos…');
    expect(truncateSpoken('hola', 1)).toBe('hola');
  });
});

describe('stripThinking', () => {
  it('saca el razonamiento de los modelos M2.x', () => {
    expect(stripThinking('<think>el usuario saluda</think>\n\n¡Hola! ¿En qué te ayudo?')).toBe('¡Hola! ¿En qué te ayudo?');
  });

  it('descarta un <think> que quedó abierto por max_tokens', () => {
    expect(stripThinking('<think>razonando sin parar')).toBe('');
  });
});
