import { fakeConfig } from '../config/testing';
import { TranscriptEvent } from './transcript-event';
import { BotVoiceService, PlayOptions } from './bot-voice.service';
import { BotReply, CallControl, ConversationService, VoiceRoute } from './conversation.service';
import { GreetingService } from './greeting.service';
import { VoiceLlmService } from './voice-llm.service';
import { TtsService } from './tts.service';
import { BrokerMessage, GlobalbotBrokerService, ReplyHandler } from './globalbot/globalbot-broker.service';
import { VoiceTurnClient } from './globalbot/voice-turn.client';
import { CallInfo, TurnAction, VoiceTurnRequest } from './globalbot/voice-turn.types';

/**
 * El canal de voz contra un pci falso (contrato §5, H3): VoiceTurnClient de verdad sobre un broker
 * en memoria. Cada test le da a pci un guion: qué responder a cada turno y cuándo.
 */

type Script = Partial<{ actions: TurnAction[]; awaitInput: boolean; committed: boolean; error: string | null }> | 'silence';

class FakePci {
  readonly requests: VoiceTurnRequest[] = [];
  readonly events: BrokerMessage[] = [];
  /** Lo que se publicó y todavía no se respondió (para responder a mano, tarde o nunca). */
  readonly waiting: { correlationId: string; request: VoiceTurnRequest }[] = [];
  /** Respuesta automática a cada turno; 'silence' = no responde (se responde a mano con answer). */
  script: (request: VoiceTurnRequest) => Script = () => ({ actions: [], awaitInput: true });
  up = true;
  private handler?: ReplyHandler;

  readonly broker = {
    replyQueue: 'globalvoice.rpc.reply.test',
    onReply: (handler: ReplyHandler) => (this.handler = handler),
    publish: (queue: string, message: BrokerMessage) => {
      if (!this.up) return false;
      if (queue === 'globalvoice.events') {
        this.events.push(message);
        return true;
      }
      const request = message.data as unknown as VoiceTurnRequest;
      this.requests.push(request);
      const script = this.script(request);
      if (script === 'silence') this.waiting.push({ correlationId: message.correlationId!, request });
      else setImmediate(() => this.reply(message.correlationId!, request.turnId, script));
      return true;
    },
  };

  /** Responde a mano el turno `index` de los que quedaron esperando. */
  answer(index: number, script: Exclude<Script, 'silence'>): void {
    const { correlationId, request } = this.waiting[index];
    this.reply(correlationId, request.turnId, script);
  }

  /** Aviso de progreso (C65) del turno `index` de los que esperan; `turnId` para mandar uno ajeno. */
  progress(index: number, data: { reason: string; label?: string; expectedMs?: number; turnId?: string }): void {
    const { correlationId, request } = this.waiting[index];
    this.handler?.({
      pattern: 'globalvoice.turn.reply',
      correlationId,
      timestamp: new Date().toISOString(),
      data: { v: 1, kind: 'progress', turnId: request.turnId, ...data },
    });
  }

  private reply(correlationId: string, turnId: string, script: Exclude<Script, 'silence'>): void {
    this.handler?.({
      pattern: 'globalvoice.turn.reply',
      correlationId,
      timestamp: new Date().toISOString(),
      data: { v: 1, turnId, actions: [], awaitInput: true, committed: false, error: null, ...script },
    });
  }
}

const say = (text: string): TurnAction => ({ type: 'say', mode: 'literal', text });
const event = (text: string): TranscriptEvent => ({ text, start: 0, end: 1, language: 'es', timestamp: new Date().toISOString() });
const route = { listen: 'int-201_a-escucha', speak: 'int-201_a' };
const info: CallInfo = { extension: '201', calledNumber: '201', callerNumber: '1555', direction: 'inbound' };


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
  // C64: en los tests la espera por silencio va en ms chicos (en producción, 3000–30000).
  protected noInputBounds: [number, number] = [10, 400];
}

function build(env: Record<string, string> = {}) {
  const config = fakeConfig({
    GLOBALBOT_URL: 'http://pci',
    GLOBALVOICE_TURN_TIMEOUT_MS: '300',
    GLOBALVOICE_FILLER_AFTER_MS: '0',
    GLOBALVOICE_FILLER_TEXT: 'Un momento…',
    GLOBALVOICE_FALLBACK_TEXT: 'No te entendí.',
    GLOBALVOICE_GLOBALBOT_DOWN_TEXT: 'No podemos atenderte.',
    GLOBALVOICE_MAX_TURN_FAILURES: '2',
    GLOBALVOICE_HANGUP_TAIL_MS: '0',
    ...env,
  });
  const pci = new FakePci();
  const turns = new VoiceTurnClient(pci.broker as unknown as GlobalbotBrokerService);
  turns.onModuleInit();

  const llmMs = Number(env.TEST_LLM_MS ?? '0');
  const complete = jest.fn(async (_messages: { role: string; content: string }[], _extra?: string, _temperature?: number) => {
    if (llmMs > 0) await new Promise((resolve) => setTimeout(resolve, llmMs)); // pci contesta enseguida, el LLM tarda
    return 'respuesta guiada.';
  });
  const llm = {
    async *stream(messages: { role: string; content: string }[], _signal?: AbortSignal, extra?: string, temperature?: number) {
      yield await complete(messages, extra, temperature);
    },
  };
  const tts = {
    streamSampleRate: 16000,
    stream: jest.fn(async function* (_text: string, _signal?: AbortSignal) {
      yield new Int16Array(3200); // distinto del literal (1600) para saber qué sonó
    }),
  };
  const literal = jest.fn(async (_text: string) => ({ sampleRate: 16000, channels: 1, samples: new Int16Array(1600) }));
  /** Si el literal ya está grabado (C60); si no, sale por el TTS en streaming. */
  const isRecorded = jest.fn(async (_text: string) => true);
  /** Lo que se pidió grabar para el caché (GreetingService decide si es un texto fijo). */
  const remember = jest.fn((_text: string) => undefined);
  /** Lo que el bot dijo, en orden (texto de cada respuesta reproducida). */
  const spoken: string[] = [];
  let hold = false;
  let release: (() => void) | undefined;
  /** Cada reproducción con su ventana de tiempo, y cuántas sonaron a la vez como máximo. */
  const plays: { samples: number; start: number; end: number }[] = [];
  let active = 0;
  let maxActive = 0;
  const playMs = Number(env.TEST_PLAY_MS ?? '0');
  const voice = {
    prepare: jest.fn(async (_room: string, _rate: number) => undefined),
    async play(_room: string, chunks: AsyncIterable<Int16Array>, options: PlayOptions) {
      const start = Date.now();
      active += 1;
      maxActive = Math.max(maxActive, active);
      let total = 0;
      for await (const chunk of chunks) total += chunk.length;
      options.onStart?.();
      if (playMs > 0) await new Promise((resolve) => setTimeout(resolve, playMs)); // lo que tarda en sonar
      active -= 1;
      plays.push({ samples: total, start, end: Date.now() });
      if (hold) await new Promise<void>((resolve) => ((release = resolve), options.signal.addEventListener('abort', () => resolve())));
      const interrupted = options.signal.aborted;
      return { interrupted, playedSamples: interrupted ? Math.floor(total / 2) : total };
    },
  };
  const gateway = {
    emitReply: jest.fn((reply: { id: string; text: string }) => {
      // Sale dos veces por respuesta (al empezar y al terminar): se anota la última.
      if (spoken.length && spokenIds.at(-1) === reply.id) spoken[spoken.length - 1] = reply.text;
      else (spoken.push(reply.text), spokenIds.push(reply.id));
    }),
    emitInterrupted: jest.fn(),
  };
  const spokenIds: string[] = [];

  const service = new TestConversation(
    gateway,
    config,
    llm as unknown as VoiceLlmService,
    tts as unknown as TtsService,
    voice as unknown as BotVoiceService,
    turns,
    { literal, isRecorded, remember } as unknown as GreetingService,
  );
  service.onModuleInit();
  const control = { hangup: jest.fn(), transfer: jest.fn(async (_extension: string, _via: string) => true) };
  const startCall = (ready?: Promise<void>) =>
    service.startCall(route, 'int-201_a', info, control as CallControl, new Date('2026-10-24T15:00:00.000Z'), ready);
  const idle = () => service.idle(route.listen);
  return {
    service,
    pci,
    complete,
    voice,
    plays,
    maxActive: () => maxActive,
    literal,
    isRecorded,
    remember,
    tts,
    spoken,
    control,
    startCall,
    idle,
    gatewayInterrupted: gateway.emitInterrupted,
    hold: () => (hold = true),
    release: () => ((hold = false), release?.()),
  };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (condition: () => boolean, ms = 2000) => {
  for (const end = Date.now() + ms; !condition() && Date.now() < end; ) await tick(5);
};

describe('ConversationService con pci (contrato §5)', () => {
  it('start: manda call.started y el turno start con los datos de la llamada; dice el saludo de pci', async () => {
    const t = build();
    t.pci.script = () => ({ actions: [say('Hola, Mesa de Ayuda.')] });
    t.startCall();
    await until(() => t.spoken.length > 0);
    await t.idle();

    expect(t.pci.events.map((e) => e.pattern)).toEqual(['call.started']);
    expect(t.pci.events[0].data).toMatchObject({ v: 2, callId: 'int-201_a', extension: '201', callerNumber: '1555', direction: 'inbound', startedAt: '2026-10-24T15:00:00.000Z' });
    expect(t.pci.requests[0]).toMatchObject({ v: 2, callId: 'int-201_a', kind: 'start', call: info });
    expect(t.pci.requests[0].text).toBeUndefined();
    expect(t.literal).toHaveBeenCalledWith('Hola, Mesa de Ayuda.');
    expect(t.spoken).toEqual(['Hola, Mesa de Ayuda.']);
  });

  it('user: guided con la instrucción sumada al prompt de voz, y `previous` = lo oído del saludo', async () => {
    const t = build();
    t.pci.script = (r) =>
      r.kind === 'start'
        ? { actions: [say('Hola.')] }
        : { actions: [{ type: 'say', mode: 'guided', instruction: 'Pedile el número de equipo.', facts: { area: 'soporte' } }] };
    t.startCall();
    await until(() => t.spoken.length === 1);
    await t.idle();
    t.service.enqueue(route, event('se me rompió la impresora'));
    await until(() => t.spoken.length === 2);
    await t.idle();

    const user = t.pci.requests[1];
    expect(user).toMatchObject({ kind: 'user', text: 'se me rompió la impresora', previous: { turnId: t.pci.requests[0].turnId, heardText: 'Hola.', interrupted: false } });
    const [messages, extra] = t.complete.mock.calls[0];
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'se me rompió la impresora' });
    expect(extra).toContain('Pedile el número de equipo.');
    expect(extra).toContain('"area":"soporte"');
    expect(t.spoken[1]).toBe('respuesta guiada.');
  });

  it('delegate: el systemPrompt y el context de pci se suman al de voz; la temperature va al LLM (C73)', async () => {
    const t = build();
    t.pci.script = (r) =>
      r.kind === 'start'
        ? { actions: [] }
        : { actions: [{ type: 'say', mode: 'delegate', systemPrompt: 'Sos de Mesa de Ayuda.', context: 'Horario: 9 a 18.', temperature: 0.2 }] };
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();
    t.service.enqueue(route, event('a qué hora atienden'));
    await until(() => t.spoken.length === 1);

    const extra = t.complete.mock.calls[0][1]!;
    expect(extra).toContain('Sos de Mesa de Ayuda.');
    expect(extra).toContain('Horario: 9 a 18.');
    expect(t.complete.mock.calls[0][2]).toBe(0.2);
  });

  it('awaitInput false → dice y manda continue; con hangup no manda continue y corta', async () => {
    const t = build();
    t.pci.script = (r) =>
      r.kind === 'start'
        ? { actions: [say('Te consulto.')], awaitInput: false }
        : { actions: [say('Listo, chau.'), { type: 'hangup' }], awaitInput: false, committed: true };
    t.startCall();
    await until(() => t.control.hangup.mock.calls.length > 0);

    expect(t.pci.requests.map((r) => r.kind)).toEqual(['start', 'continue']);
    expect(t.pci.requests[1].text).toBeUndefined();
    expect(t.spoken).toEqual(['Te consulto.', 'Listo, chau.']);
    expect(t.control.hangup).toHaveBeenCalledWith('bot_hangup');
  });

  it('hangup: espera GLOBALVOICE_HANGUP_TAIL_MS después de la despedida antes de cortar', async () => {
    const t = build({ GLOBALVOICE_HANGUP_TAIL_MS: '150' });
    t.pci.script = () => ({ actions: [say('Gracias por comunicarte.'), { type: 'hangup' }], committed: true });
    t.startCall();
    await until(() => t.spoken.length > 0);
    await tick(60);
    expect(t.control.hangup).not.toHaveBeenCalled();
    await until(() => t.control.hangup.mock.calls.length > 0);
    expect(t.spoken).toEqual(['Gracias por comunicarte.']);
    expect(t.control.hangup).toHaveBeenCalledWith('bot_hangup');
  });

  it('transfer: dice lo que haya y pide el REFER al interno', async () => {
    const t = build();
    t.pci.script = () => ({ actions: [say('Te paso con soporte.'), { type: 'transfer', extension: '305' }], committed: true });
    t.startCall();
    await until(() => t.control.transfer.mock.calls.length > 0);
    expect(t.spoken).toEqual(['Te paso con soporte.']);
    expect(t.control.transfer).toHaveBeenCalledWith('305', 'refer');
    expect(t.control.hangup).not.toHaveBeenCalled();
  });

  it('transfer con via bridge (C71): pide el puente al número, y un via desconocido vale refer', async () => {
    const t = build();
    t.pci.script = () => ({ actions: [say('Te paso.'), { type: 'transfer', extension: '+5491112345678', via: 'bridge', failText: 'No pude.' }], committed: true });
    t.startCall();
    await until(() => t.control.transfer.mock.calls.length > 0);
    expect(t.control.transfer).toHaveBeenCalledWith('+5491112345678', 'bridge');

    const u = build();
    u.pci.script = () => ({ actions: [{ type: 'transfer', extension: '305', via: 'otro' } as never], committed: true });
    u.startCall();
    await until(() => u.control.transfer.mock.calls.length > 0);
    expect(u.control.transfer).toHaveBeenCalledWith('305', 'refer');
  });

  it('transfer que falla con failText (C70): dice el failText y corta con bot_hangup, sin continue', async () => {
    const t = build();
    t.control.transfer.mockResolvedValueOnce(false);
    t.pci.script = () => ({
      actions: [say('Te paso con soporte.'), { type: 'transfer', extension: '950', failText: 'No pude transferirte.', announce: 'Llama Juan.' }],
      committed: true,
      awaitInput: false,
    });
    t.startCall();
    await until(() => t.control.hangup.mock.calls.length > 0);
    await t.idle();

    expect(t.control.transfer).toHaveBeenCalledWith('950', 'refer');
    expect(t.spoken).toEqual(['Te paso con soporte.', 'No pude transferirte.']);
    expect(t.control.hangup).toHaveBeenCalledWith('bot_hangup');
    expect(t.pci.requests.map((r) => r.kind)).toEqual(['start']);
  });

  it('transfer que falla sin failText (pci viejo): aviso de pci caído y corte con error, sin continue', async () => {
    const t = build();
    t.control.transfer.mockResolvedValueOnce(false);
    t.pci.script = () => ({ actions: [say('Te paso con soporte.'), { type: 'transfer', extension: '305' }], committed: true, awaitInput: false });
    t.startCall();
    await until(() => t.control.hangup.mock.calls.length > 0);
    await t.idle();

    expect(t.control.transfer).toHaveBeenCalledWith('305', 'refer');
    expect(t.spoken).toEqual(['Te paso con soporte.', 'No podemos atenderte.']);
    expect(t.control.hangup).toHaveBeenCalledWith('error');
    expect(t.pci.requests.map((r) => r.kind)).toEqual(['start']); // nada de continue
  });

  it('start que vence o vuelve con error: aviso de pci caído y corte (DA11)', async () => {
    const t = build();
    t.pci.script = () => ({ error: 'flow_not_found' });
    t.startCall();
    await until(() => t.control.hangup.mock.calls.length > 0);
    expect(t.spoken).toEqual(['No podemos atenderte.']);
    expect(t.control.hangup).toHaveBeenCalledWith('error');
  });

  it('sin broker el turno falla enseguida (sin esperar el timeout)', async () => {
    const t = build({ GLOBALVOICE_TURN_TIMEOUT_MS: '60000' });
    t.pci.up = false;
    t.startCall();
    await until(() => t.control.hangup.mock.calls.length > 0, 500);
    expect(t.control.hangup).toHaveBeenCalledWith('error');
  });

  it('turno que vence: fallback y sigue; la respuesta tardía se descarta; una buena resetea el contador', async () => {
    const t = build();
    let n = 0;
    // vence → buena → error: si la buena no pusiera el contador en 0, el error sería la 2.ª falla y cortaría.
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : [() => 'silence' as const, () => ({ actions: [say('Ahora sí.')] }), () => ({ error: 'x' })][n++]());
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();

    t.service.enqueue(route, event('hola hola'));
    await until(() => t.spoken.length === 1);
    expect(t.spoken).toEqual(['No te entendí.']);
    await t.idle();
    t.pci.answer(0, { actions: [say('Tarde.')] }); // tardía, no committed: no se dice
    await tick(20);

    t.service.enqueue(route, event('otra vez'));
    await until(() => t.spoken.length === 2);
    await t.idle();
    t.service.enqueue(route, event('y otra'));
    await until(() => t.spoken.length === 3);
    expect(t.spoken).toEqual(['No te entendí.', 'Ahora sí.', 'No te entendí.']);
    expect(t.control.hangup).not.toHaveBeenCalled();
  });

  it('C69: una respuesta tardía (no committed) prueba que pci está vivo: el turno vencido siguiente no corta', async () => {
    const t = build();
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : 'silence');
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();

    t.service.enqueue(route, event('necesito cambiar la clave'));
    await until(() => t.spoken.length === 1);
    await t.idle();
    t.pci.answer(0, { actions: [say('Tarde.')] }); // tardía: no se dice, pero las fallas vuelven a 0
    await tick(20);

    t.service.enqueue(route, event('de la VPN'));
    await until(() => t.spoken.length === 2);
    await t.idle();
    expect(t.spoken).toEqual(['No te entendí.', 'No te entendí.']);
    expect(t.control.hangup).not.toHaveBeenCalled();
  });

  it('una respuesta committed que llega tarde se ejecuta igual (C31)', async () => {
    const t = build();
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : 'silence');
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();
    t.service.enqueue(route, event('creame un ticket'));
    await until(() => t.spoken.length === 1); // fallback
    await t.idle();

    t.pci.answer(0, { actions: [say('Te creé el ticket 42.')], committed: true });
    await until(() => t.spoken.length === 2);
    expect(t.spoken).toEqual(['No te entendí.', 'Te creé el ticket 42.']);
  });

  it('GLOBALVOICE_MAX_TURN_FAILURES fallas seguidas: aviso de pci caído y corte', async () => {
    const t = build();
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : { error: 'db_down' });
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();
    t.service.enqueue(route, event('primera vez'));
    await until(() => t.spoken.length === 1);
    await t.idle();
    expect(t.control.hangup).not.toHaveBeenCalled();
    t.service.enqueue(route, event('segunda vez'));
    await until(() => t.control.hangup.mock.calls.length > 0);
    expect(t.spoken).toEqual(['No te entendí.', 'No podemos atenderte.']);
    expect(t.control.hangup).toHaveBeenCalledWith('error');
  });

  it('el usuario habla con un turno pendiente no committed: se descarta y se rehace con supersedes y todo junto', async () => {
    const t = build();
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : r.supersedes ? { actions: [say('Entendido todo.')], superseded: true } as never : 'silence');
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();
    t.service.enqueue(route, event('se me rompió'));
    await until(() => t.pci.requests.length === 2);
    t.service.enqueue(route, event('la impresora del tercer piso'));
    t.pci.answer(0, { actions: [say('¿Qué se rompió?')] });
    await until(() => t.spoken.length === 1);

    const redo = t.pci.requests[2];
    expect(redo).toMatchObject({ kind: 'user', supersedes: t.pci.requests[1].turnId, text: 'se me rompió la impresora del tercer piso' });
    expect(t.spoken).toEqual(['Entendido todo.']);
  });

  it('el usuario habla con un turno pendiente committed: se dice igual y lo nuevo va después como user', async () => {
    const t = build();
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : r.text === 'gracias' ? { actions: [say('De nada.')] } : 'silence');
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();
    t.service.enqueue(route, event('creame el ticket'));
    await until(() => t.pci.requests.length === 2);
    t.service.enqueue(route, event('gracias'));
    t.pci.answer(0, { actions: [say('Ticket creado.')], committed: true });
    await until(() => t.spoken.length === 2);

    expect(t.spoken).toEqual(['Ticket creado.', 'De nada.']);
    expect(t.pci.requests[2]).toMatchObject({ kind: 'user', text: 'gracias' });
    expect(t.pci.requests[2].supersedes).toBeUndefined();
  });

  it('barge-in mientras el bot habla: el próximo turno lleva previous.interrupted con lo oído', async () => {
    const t = build();
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [say('Bienvenido a la mesa de ayuda.')] } : { actions: [say('Dale.')] });
    t.hold();
    t.startCall();
    await until(() => t.spoken.length === 1);
    t.service.enqueue(route, event('pará pará quiero hablar'));
    await until(() => t.pci.requests.length === 2);
    t.release();
    await t.idle();

    expect(t.pci.requests[1].previous).toMatchObject({ turnId: t.pci.requests[0].turnId, interrupted: true });
    expect(t.pci.requests[1].previous!.heardText).toMatch(/…$/);
  });

  it('relleno: si pci tarda más que GLOBALVOICE_FILLER_AFTER_MS, "Un momento…" una sola vez', async () => {
    const t = build({ GLOBALVOICE_FILLER_AFTER_MS: '30', GLOBALVOICE_TURN_TIMEOUT_MS: '2000' });
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : 'silence');
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();
    t.service.enqueue(route, event('una consulta'));
    await until(() => t.spoken.length === 1);
    await tick(80);
    t.pci.answer(0, { actions: [say('Acá está.')] });
    await until(() => t.spoken.length === 2);
    expect(t.spoken).toEqual(['Un momento…', 'Acá está.']);
  });

  it('C65 (cambia C49): si pci contesta enseguida y el LLM tarda, también hay aviso, y nunca encima de la respuesta', async () => {
    // El caso de la prueba en vivo: pci contesta en ms (delegate) y el LLM tarda más que el plazo.
    const t = build({ GLOBALVOICE_FILLER_AFTER_MS: '30', GLOBALVOICE_TURN_TIMEOUT_MS: '2000', TEST_LLM_MS: '80', TEST_PLAY_MS: '20' });
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : { actions: [{ type: 'say', mode: 'delegate', systemPrompt: 'x' }] });
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();
    t.service.enqueue(route, event('una consulta'));
    await until(() => t.plays.length === 2);
    await t.idle();
    expect(t.plays.map((p) => p.samples)).toEqual([1600, 3200]); // "Un momento…" y la respuesta
    expect(t.spoken).toEqual(['Un momento…', 'respuesta guiada.']);
    expect(t.maxActive()).toBe(1);
  });

  it('si pci tarda, el relleno suena y la respuesta arranca después, con una pausa: nunca a la vez', async () => {
    const t = build({ GLOBALVOICE_FILLER_AFTER_MS: '30', GLOBALVOICE_TURN_TIMEOUT_MS: '2000', TEST_PLAY_MS: '80' });
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : 'silence');
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();
    t.service.enqueue(route, event('una consulta'));
    await until(() => t.plays.length === 0 && t.spoken.length === 1, 500); // el relleno empezó
    await tick(20);
    t.pci.answer(0, { actions: [{ type: 'say', mode: 'guided', instruction: 'Respondé.' }] }); // llega mientras suena el relleno
    await until(() => t.plays.length === 2);

    const [filler, reply] = t.plays;
    expect(filler.samples).toBe(1600); // el relleno (literal)
    expect(reply.samples).toBe(3200); // la respuesta del LLM
    expect(t.maxActive()).toBe(1);
    expect(reply.start).toBeGreaterThanOrEqual(filler.end + 200);
  });

  it('una oración con 3 o más palabras en inglés no se dice: se corta el LLM y se le pide una vez más', async () => {
    const t = build();
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : { actions: [{ type: 'say', mode: 'delegate' }] });
    t.complete
      .mockResolvedValueOnce('S Counting and calculating; your daughter is right to say I don’t know.')
      .mockResolvedValueOnce('Tu hija tiene razón.');
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();
    t.service.enqueue(route, event('contá hasta diez'));
    await until(() => t.spoken.length === 1);
    await t.idle();

    expect(t.complete).toHaveBeenCalledTimes(2);
    expect(t.spoken).toEqual(['Tu hija tiene razón.']);
  });

  it('una o dos palabras en inglés (un nombre propio, un término) se dicen igual, sin reintento', async () => {
    const t = build();
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : { actions: [{ type: 'say', mode: 'delegate' }] });
    t.complete.mockResolvedValueOnce('Mandalo por WhatsApp o por el chat de Microsoft Teams, así lo vemos.');
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();
    t.service.enqueue(route, event('cómo lo mando'));
    await until(() => t.spoken.length === 1);
    await t.idle();

    expect(t.complete).toHaveBeenCalledTimes(1);
    expect(t.spoken).toEqual(['Mandalo por WhatsApp o por el chat de Microsoft Teams, así lo vemos.']);
  });

  it('el relleno no arranca si la respuesta ya tiene audio cuando vence el plazo', async () => {
    const t = build({ GLOBALVOICE_FILLER_AFTER_MS: '40', GLOBALVOICE_TURN_TIMEOUT_MS: '2000', TEST_PLAY_MS: '100' });
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : { actions: [say('Enseguida.')] });
    t.startCall();
    await until(() => t.pci.requests.length === 1);
    await t.idle();
    t.service.enqueue(route, event('una consulta'));
    await until(() => t.plays.length === 1);
    await tick(150); // ya pasó el plazo del relleno mientras sonaba la respuesta
    expect(t.plays).toHaveLength(1);
    expect(t.spoken).toEqual(['Enseguida.']);
  });

  it('al atender la voz del bot entra al room enseguida (en paralelo con el start), y no habla antes de que la llamada esté atendida (C62)', async () => {
    const t = build();
    t.pci.script = () => ({ actions: [say('Hola.')] }); // pci contesta al toque
    const notBefore = Date.now() + 120;
    t.startCall(new Promise((resolve) => setTimeout(resolve, 120)));
    expect(t.voice.prepare).toHaveBeenCalledWith('int-201_a', 16000); // antes de tener respuesta
    await until(() => t.plays.length === 1);
    expect(t.plays[0].start).toBeGreaterThanOrEqual(notBefore - 5);
  });

  it('con pci, un room sin llamada no se atiende (la charla libre es solo del modo local)', () => {
    const t = build();
    expect(t.service.enqueue({ listen: 'demo', speak: 'demo-habla' }, event('hola'))).toBe(false);
    expect(t.service.dtmf({ listen: 'demo', speak: 'demo-habla' }, '1')).toBe(false);
    expect(t.pci.requests).toHaveLength(0);
  });

  it('C58: con ruido sostenido, agotadas las retomas, aviso entero; previous = lo oído (interrupted) y lo dicho va después', async () => {
    const t = build({ GLOBALVOICE_MAX_RESUMES: '1', GLOBALVOICE_TRANSCRIPT_WAIT_MS: '30', GLOBALVOICE_RESUME_REWIND_MS: '0', GLOBALVOICE_NOISE_TEXT: 'Hay mucho ruido.' });
    t.pci.script = (r) => (r.kind === 'start' ? { actions: [say('Bienvenido a la mesa de ayuda.')] } : { actions: [say('Dale.')] });
    t.hold();
    t.startCall();
    await until(() => t.spoken.length === 1);
    for (let cut = 0; cut < 2; cut++) {
      t.service.speechSignal(route, 'speech_started');
      await tick(10);
      t.service.speechSignal(route, 'speech_ended');
      await tick(60);
    }
    await until(() => t.literal.mock.calls.some(([text]) => text === 'Hay mucho ruido.'));
    await until(() => t.spoken.length === 2);
    expect(t.spoken[1]).toBe('Hay mucho ruido.');

    // Durante el aviso: ni la señal ni una frase lo cortan, y no sale ningún turno.
    t.service.speechSignal(route, 'speech_started');
    t.service.enqueue(route, event('no te escucho bien'));
    t.service.speechSignal(route, 'speech_ended');
    await tick(20);
    expect(t.pci.requests).toHaveLength(1);
    t.release();
    await until(() => t.pci.requests.length === 2);
    await t.idle();

    expect(t.pci.requests[1]).toMatchObject({ kind: 'user', text: 'no te escucho bien', previous: { turnId: t.pci.requests[0].turnId, interrupted: true } });
    expect(t.pci.requests[1].previous!.heardText).not.toContain('ruido');
    expect(t.control.hangup).not.toHaveBeenCalled();
    expect(t.spoken).toEqual(['Bienvenido a la mesa de ayuda.', 'Hay mucho ruido.', 'Dale.']);
  });

  it('C60: un literal sin grabar sale por el TTS en streaming, tal cual, y se graba aparte para la próxima', async () => {
    const t = build();
    t.isRecorded.mockResolvedValue(false);
    t.pci.script = () => ({ actions: [say('Seleccione una opción: 1. Soporte.')] });
    t.startCall();
    await until(() => t.plays.length === 1);
    await t.idle();

    expect(t.tts.stream).toHaveBeenCalledWith('Seleccione una opción: 1. Soporte.', expect.any(AbortSignal));
    expect(t.tts.stream).toHaveBeenCalledTimes(1); // el texto entero, sin partir en oraciones
    expect(t.plays[0].samples).toBe(3200); // sonó lo del streaming, no lo del caché
    expect(t.remember).toHaveBeenCalledWith('Seleccione una opción: 1. Soporte.'); // GreetingService decide si lo graba
    expect(t.literal).not.toHaveBeenCalled(); // no se pide entero: sonó por streaming
    expect(t.complete).not.toHaveBeenCalled(); // sin LLM
    expect(t.spoken).toEqual(['Seleccione una opción: 1. Soporte.']);
  });

  it('C60: un literal ya grabado sale del caché, sin TTS', async () => {
    const t = build();
    t.pci.script = () => ({ actions: [say('Hola.')] });
    t.startCall();
    await until(() => t.plays.length === 1);
    expect(t.tts.stream).not.toHaveBeenCalled();
    expect(t.plays[0].samples).toBe(1600);
  });

  describe('avisos durante esperas largas (C65)', () => {
    const notices = {
      GLOBALVOICE_FILLER_AFTER_MS: '20',
      GLOBALVOICE_WAIT_INTERVAL_MS: '30',
      GLOBALVOICE_TURN_TIMEOUT_MS: '2000',
      GLOBALVOICE_WAIT_TEXTS: 'Sigo acá.\nDame un segundito.\nYa casi lo tengo.',
      GLOBALVOICE_WAIT_TEXTS_SOURCE: 'Estoy consultando {label}.\nBusco la información.',
      GLOBALVOICE_WAIT_TEXTS_TICKET: 'Estoy cargando el pedido.',
    };
    const waitingCall = async (env: Record<string, string> = {}) => {
      const t = build({ ...notices, ...env });
      t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : 'silence');
      t.startCall();
      await until(() => t.pci.requests.length === 1);
      await t.idle();
      t.service.enqueue(route, event('una consulta'));
      await until(() => t.pci.waiting.length === 1);
      return t;
    };

    it('el request lleva progress: true', async () => {
      const t = await waitingCall();
      expect(t.pci.requests.every((r) => r.progress === true)).toBe(true);
    });

    it('varios avisos, distintos, cada GLOBALVOICE_WAIT_INTERVAL_MS desde que terminó el anterior, hasta GLOBALVOICE_WAIT_MAX', async () => {
      const t = await waitingCall();
      await until(() => t.spoken.length === 3);
      await tick(150); // no hay un cuarto
      t.pci.answer(0, { actions: [say('Acá está.')] });
      await until(() => t.spoken.length === 4);

      const said = t.spoken.slice(0, 3);
      expect(new Set(said).size).toBe(3);
      for (const text of said) expect(['Sigo acá.', 'Dame un segundito.', 'Ya casi lo tengo.']).toContain(text);
      expect(t.spoken[3]).toBe('Acá está.');
      for (let i = 1; i < 3; i++) expect(t.plays[i].start - t.plays[i - 1].end).toBeGreaterThanOrEqual(25);
    });

    it('con un progress, los avisos son de su motivo; {label} con el nombre para voz de la fuente', async () => {
      const t = await waitingCall({ GLOBALVOICE_FILLER_AFTER_MS: '40', GLOBALVOICE_WAIT_MAX: '2', GLOBALVOICE_WAIT_TEXTS_SOURCE: 'Estoy consultando {label}.' });
      t.pci.progress(0, { reason: 'source', label: 'el servicio del clima', expectedMs: 500 });
      await until(() => t.spoken.length === 2);
      expect(t.spoken[0]).toBe('Estoy consultando el servicio del clima.');
      expect(t.spoken[1]).toBe('Estoy consultando el servicio del clima.'); // uno solo en la lista: se repite
    });

    it('un progress sin nombre para voz usa los textos de su motivo sin {label}; un motivo sin lista, los genéricos', async () => {
      const t = await waitingCall({ GLOBALVOICE_FILLER_AFTER_MS: '40', GLOBALVOICE_WAIT_MAX: '1' });
      t.pci.progress(0, { reason: 'source' });
      await until(() => t.spoken.length === 1);
      expect(t.spoken).toEqual(['Busco la información.']);

      const u = await waitingCall({ GLOBALVOICE_FILLER_AFTER_MS: '40', GLOBALVOICE_WAIT_MAX: '1' });
      u.pci.progress(0, { reason: 'webhook' });
      await until(() => u.spoken.length === 1);
      expect(['Sigo acá.', 'Dame un segundito.', 'Ya casi lo tengo.']).toContain(u.spoken[0]);
    });

    it('cada progress estira el límite a ahora + expectedMs + 1 s: pci responde después del timeout normal y se dice', async () => {
      const t = await waitingCall({ GLOBALVOICE_TURN_TIMEOUT_MS: '100', GLOBALVOICE_WAIT_MAX: '0' });
      t.pci.progress(0, { reason: 'ticket', expectedMs: 200 });
      await tick(250); // pasó el timeout normal (100)
      t.pci.answer(0, { actions: [say('Listo, quedó cargado.')] });
      await until(() => t.spoken.length === 1);
      expect(t.spoken).toEqual(['Listo, quedó cargado.']);
      expect(t.control.hangup).not.toHaveBeenCalled();
    });

    it('nunca más allá de GLOBALVOICE_TURN_TIMEOUT_MAX_MS desde que se mandó el turno', async () => {
      const t = await waitingCall({ GLOBALVOICE_TURN_TIMEOUT_MS: '100', GLOBALVOICE_TURN_TIMEOUT_MAX_MS: '200', GLOBALVOICE_WAIT_MAX: '0' });
      const sentAt = Date.now();
      t.pci.progress(0, { reason: 'webhook', expectedMs: 10000 });
      await until(() => t.spoken.length === 1, 1500);
      expect(t.spoken).toEqual(['No te entendí.']); // fallback
      expect(Date.now() - sentAt).toBeLessThan(800);
    });

    it('un progress de otro turno no estira nada', async () => {
      const t = await waitingCall({ GLOBALVOICE_TURN_TIMEOUT_MS: '100', GLOBALVOICE_WAIT_MAX: '0' });
      t.pci.progress(0, { reason: 'ticket', expectedMs: 5000, turnId: 'otro' });
      await until(() => t.spoken.length === 1, 1000);
      expect(t.spoken).toEqual(['No te entendí.']);
    });

    it('un progress que llega después del timeout no se toma como respuesta', async () => {
      const t = await waitingCall({ GLOBALVOICE_TURN_TIMEOUT_MS: '60', GLOBALVOICE_WAIT_MAX: '0' });
      await until(() => t.spoken.length === 1);
      t.pci.progress(0, { reason: 'source', expectedMs: 1000 });
      await tick(50);
      await t.idle();
      expect(t.spoken).toEqual(['No te entendí.']);
    });

    it('un aviso cortado por la señal del VAD no se retoma; si era ruido, sigue el próximo aviso', async () => {
      const t = await waitingCall({ GLOBALVOICE_TRANSCRIPT_WAIT_MS: '20', GLOBALVOICE_WAIT_MAX: '2', GLOBALVOICE_WAIT_INTERVAL_MS: '60' });
      t.hold();
      await until(() => t.plays.length === 1); // el primer aviso está sonando
      t.service.speechSignal(route, 'speech_started');
      t.release();
      t.service.speechSignal(route, 'speech_ended'); // era ruido: no llega texto
      await until(() => t.plays.length === 2, 1000);
      await tick(50);
      expect(t.plays).toHaveLength(2); // el segundo aviso, sin retomar el primero
      expect(t.spoken[1]).not.toBe(t.spoken[0]);
      expect(t.gatewayInterrupted).not.toHaveBeenCalled();
    });

    it('sin GLOBALVOICE_WAIT_TEXTS se usa GLOBALVOICE_FILLER_TEXT', async () => {
      const t = await waitingCall({ GLOBALVOICE_WAIT_TEXTS: '', GLOBALVOICE_WAIT_MAX: '1' });
      await until(() => t.spoken.length === 1);
      expect(t.spoken).toEqual(['Un momento…']);
    });
  });

  describe('espera por silencio (C64)', () => {
    const ask = (noInputMs: number, extra: Record<string, unknown> = {}) => ({ actions: [say('¿Algo más en lo que te pueda ayudar?')], awaitInput: true, noInputMs, ...extra });
    const kinds = (t: ReturnType<typeof build>) => t.pci.requests.map((r) => r.kind);

    it('sin entrada en noInputMs (desde que terminó de sonar), manda no_input con previous; la despedida cierra', async () => {
      const t = build({ TEST_PLAY_MS: '60' });
      t.pci.script = (r) =>
        r.kind === 'start' ? ask(40) : r.kind === 'no_input' ? { actions: [say('Gracias por comunicarte.'), { type: 'hangup' }], committed: true } : {};
      const startedAt = Date.now();
      t.startCall();
      await until(() => t.control.hangup.mock.calls.length > 0);

      expect(kinds(t)).toEqual(['start', 'no_input']);
      const noInput = t.pci.requests[1];
      expect(noInput.text).toBeUndefined();
      expect(noInput.previous).toMatchObject({ turnId: t.pci.requests[0].turnId, heardText: '¿Algo más en lo que te pueda ayudar?', interrupted: false });
      expect(t.plays[0].end - startedAt).toBeGreaterThanOrEqual(55); // el audio sonó entero antes de contar
      expect(t.spoken).toEqual(['¿Algo más en lo que te pueda ayudar?', 'Gracias por comunicarte.']);
      expect(t.control.hangup).toHaveBeenCalledWith('bot_hangup');
    });

    it('una transcripción o una tecla antes de que venza la cancelan: va como user, sin no_input', async () => {
      const t = build();
      t.pci.script = (r) => (r.kind === 'start' ? ask(80) : { actions: [say('Dale.')] });
      t.startCall();
      await until(() => t.spoken.length === 1);
      await t.idle();
      t.service.enqueue(route, event('sí, otra cosa'));
      await until(() => t.pci.requests.length === 2);
      await t.idle();
      await tick(150);
      expect(kinds(t)).toEqual(['start', 'user']);

      const u = build();
      u.pci.script = (r) => (r.kind === 'start' ? ask(80) : { actions: [say('Dale.')] });
      u.startCall();
      await until(() => u.spoken.length === 1);
      await u.idle();
      u.service.dtmf(route, '2');
      await until(() => u.pci.requests.length === 2);
      await u.idle();
      await tick(150);
      expect(kinds(u)).toEqual(['start', 'user']);
    });

    it('mientras el usuario habla queda en pausa; si era ruido (sin texto), arranca entera tras esperar la transcripción', async () => {
      const t = build({ GLOBALVOICE_TRANSCRIPT_WAIT_MS: '50' });
      t.pci.script = (r) => (r.kind === 'start' ? ask(60) : { actions: [say('Chau.'), { type: 'hangup' }], committed: true });
      t.startCall();
      await until(() => t.spoken.length === 1);
      await t.idle();

      t.service.speechSignal(route, 'speech_started');
      await tick(150); // habla más que noInputMs: no vence
      expect(kinds(t)).toEqual(['start']);

      const endedAt = Date.now();
      t.service.speechSignal(route, 'speech_ended'); // era ruido: no llega texto
      await until(() => t.pci.requests.length === 2);
      expect(kinds(t)).toEqual(['start', 'no_input']);
      expect(Date.now() - endedAt).toBeGreaterThanOrEqual(100); // espera de la transcripción (50) + noInputMs (60)
    });

    it('si la persona habla mientras el no_input espera respuesta (no committed), se rehace como user con supersedes', async () => {
      const t = build();
      t.pci.script = (r) => (r.kind === 'start' ? ask(30) : r.kind === 'no_input' ? 'silence' : { actions: [say('Te escucho.')] });
      t.startCall();
      await until(() => t.pci.requests.length === 2);
      expect(t.pci.requests[1].kind).toBe('no_input');

      t.service.enqueue(route, event('sí, estoy acá'));
      t.pci.answer(0, { actions: [say('Gracias por comunicarte.'), { type: 'hangup' }] }); // no committed
      await until(() => t.pci.requests.length === 3);
      await t.idle();
      expect(t.pci.requests[2]).toMatchObject({ kind: 'user', text: 'sí, estoy acá', supersedes: t.pci.requests[1].turnId });
      expect(t.control.hangup).not.toHaveBeenCalled();
    });

    it('sin noInputMs espera sin límite; noInputMs fuera de rango se lleva al borde; terminar la llamada la cancela', async () => {
      const t = build();
      t.pci.script = (r) => (r.kind === 'start' ? { actions: [say('Hola.')], awaitInput: true } : {});
      t.startCall();
      await until(() => t.spoken.length === 1);
      await tick(200);
      expect(kinds(t)).toEqual(['start']);

      const u = build();
      u.pci.script = (r) => (r.kind === 'start' ? ask(5) : {}); // debajo del mínimo (10 en los tests)
      u.startCall();
      await until(() => u.pci.requests.length === 2);
      expect(u.pci.requests[1].kind).toBe('no_input');

      const v = build();
      v.pci.script = (r) => (r.kind === 'start' ? ask(100) : {});
      v.startCall();
      await until(() => v.spoken.length === 1);
      await v.idle();
      v.service.end(route.listen);
      await tick(200);
      expect(kinds(v)).toEqual(['start']);
    });
  });

  describe('teclas (C57)', () => {
    it('una tecla mientras el bot habla lo corta en el acto y va como dtmf del turno user, sin text', async () => {
      const t = build();
      t.pci.script = (r) => (r.kind === 'start' ? { actions: [say('Para soporte marcá 1, para ventas 2.')] } : { actions: [say('Te paso con soporte.')] });
      t.hold();
      t.startCall();
      await until(() => t.spoken.length === 1);
      expect(t.service.dtmf(route, '1')).toBe(true);
      await until(() => t.pci.requests.length === 2);
      t.release();
      await t.idle();

      const user = t.pci.requests[1];
      expect(user).toMatchObject({ kind: 'user', dtmf: '1', previous: { turnId: t.pci.requests[0].turnId, interrupted: true } });
      expect(user.text).toBeUndefined();
      expect(t.spoken).toEqual(['Para soporte marcá 1, para ventas 2.', 'Te paso con soporte.']);
    });

    it('corta aunque GLOBALVOICE_BARGE_IN_MIN_WORDS no deje cortar a una palabra suelta', async () => {
      const t = build({ GLOBALVOICE_BARGE_IN_MIN_WORDS: '3' });
      t.pci.script = (r) => (r.kind === 'start' ? { actions: [say('Bienvenido.')] } : { actions: [say('Dale.')] });
      t.hold();
      t.startCall();
      await until(() => t.spoken.length === 1);
      t.service.enqueue(route, event('ajá')); // no corta: queda pendiente
      await tick(20);
      expect(t.pci.requests).toHaveLength(1);
      t.service.dtmf(route, '3'); // corta, y van las dos juntas
      await until(() => t.pci.requests.length === 2);
      t.release();
      await t.idle();

      expect(t.pci.requests[1]).toMatchObject({ kind: 'user', text: 'ajá', dtmf: '3' });
    });

    it('una tecla sola con el bot callado: turno user con dtmf; al LLM de voz le llega escrita', async () => {
      const t = build();
      t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : { actions: [{ type: 'say', mode: 'guided', instruction: 'Confirmá la opción.' }] });
      t.startCall();
      await until(() => t.pci.requests.length === 1);
      await t.idle();
      t.service.dtmf(route, '#');
      await until(() => t.spoken.length === 1);
      await t.idle();

      expect(t.pci.requests[1]).toMatchObject({ kind: 'user', dtmf: '#' });
      expect(t.pci.requests[1].text).toBeUndefined();
      expect(t.complete.mock.calls[0][0].at(-1)).toEqual({ role: 'user', content: '(marcó la tecla #)' });
    });

    it('una tecla con un turno pendiente no committed: se rehace con supersedes, el texto y la tecla juntos', async () => {
      const t = build();
      t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : r.supersedes ? { actions: [say('Soporte, entonces.')] } : 'silence');
      t.startCall();
      await until(() => t.pci.requests.length === 1);
      await t.idle();
      t.service.enqueue(route, event('quiero hablar con alguien'));
      await until(() => t.pci.requests.length === 2);
      t.service.dtmf(route, '1');
      t.pci.answer(0, { actions: [say('¿Con qué área?')] });
      await until(() => t.spoken.length === 1);

      expect(t.pci.requests[2]).toMatchObject({ kind: 'user', supersedes: t.pci.requests[1].turnId, text: 'quiero hablar con alguien', dtmf: '1' });
      expect(t.spoken).toEqual(['Soporte, entonces.']);
    });

    it('dos teclas con el turno de la primera pendiente: se rehace con la última', async () => {
      const t = build();
      t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : r.supersedes ? { actions: [say('Ventas.')] } : 'silence');
      t.startCall();
      await until(() => t.pci.requests.length === 1);
      await t.idle();
      t.service.dtmf(route, '1');
      await until(() => t.pci.requests.length === 2);
      t.service.dtmf(route, '2');
      t.pci.answer(0, { actions: [say('Soporte.')] });
      await until(() => t.spoken.length === 1);

      expect(t.pci.requests[1]).toMatchObject({ dtmf: '1' });
      expect(t.pci.requests[2]).toMatchObject({ supersedes: t.pci.requests[1].turnId, dtmf: '2' });
      expect(t.pci.requests[2].text).toBeUndefined();
      expect(t.spoken).toEqual(['Ventas.']);
    });

    it('una tecla con un turno pendiente committed: se dice igual y la tecla va después en su propio turno', async () => {
      const t = build();
      t.pci.script = (r) => (r.kind === 'start' ? { actions: [] } : r.dtmf === '9' ? { actions: [say('Volvemos al menú.')] } : 'silence');
      t.startCall();
      await until(() => t.pci.requests.length === 1);
      await t.idle();
      t.service.enqueue(route, event('creame el ticket'));
      await until(() => t.pci.requests.length === 2);
      t.service.dtmf(route, '9');
      t.pci.answer(0, { actions: [say('Ticket creado.')], committed: true });
      await until(() => t.spoken.length === 2);

      expect(t.spoken).toEqual(['Ticket creado.', 'Volvemos al menú.']);
      expect(t.pci.requests[2]).toMatchObject({ kind: 'user', dtmf: '9' });
      expect(t.pci.requests[2].supersedes).toBeUndefined();
      expect(t.pci.requests[2].text).toBeUndefined();
    });
  });
});
