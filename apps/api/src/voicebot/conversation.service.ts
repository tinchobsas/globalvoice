import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { PcmAudio } from '../calls/wav';
import { TranscriptEvent } from './transcript-event';
import { BotVoiceService, PlayResult } from './bot-voice.service';
import { ChatMessage, VoiceLlmService } from './voice-llm.service';
import { TtsService } from './tts.service';
import { englishWords } from './english-words';
import { GreetingService } from './greeting.service';
import { VoiceTurnClient } from './globalbot/voice-turn.client';
import { CallInfo, EndReason, Spoken, TransferVia, TurnAction, TurnKind, TurnProgress, VoiceTurnReply } from './globalbot/voice-turn.types';
import { untilForeignScript } from './foreign-script';
import { eager, ReplyAudio, splitSentences } from './reply-audio';
import { TurnClock } from './turn-clock';
import { pickWaitText, WaitTextsUsed, waitTexts } from './wait-notices';

export { truncateSpoken } from './reply-audio';

/** Si se cortó antes de que sonara esto, se considera que el usuario no oyó la respuesta. */
const MIN_HEARD_MS = 300;

/** Una respuesta del bot: sale al empezar a sonar y otra vez, con el texto completo, al terminar. */
export interface BotReply {
  /** Identifica la respuesta: las dos salidas llevan el mismo. */
  id: string;
  /** Room donde habló el bot. */
  room: string;
  /** Room donde se escuchó al usuario (el del STT). */
  listenRoom: string;
  text: string;
  /** La transcripción que la originó. */
  inReplyTo: string;
}

/** Dónde escucha el STT (y se lleva la conversación) y dónde habla el bot. */
export interface VoiceRoute {
  listen: string;
  speak: string;
}

interface Pending {
  text: string;
  /** Tecla del que llama (C57). Con pci va como `dtmf` del turno, no como texto. */
  dtmf?: string;
  /** Se llama cuando el turno que incluye este texto terminó (bien o mal): ahí se hace el ack. */
  onSettled?: () => void;
  /** Cuándo llegó a la API y cuándo lo generó el STT (epoch ms), para medir la latencia. */
  receivedAt: number;
  transcribedAt: number;
}

interface Turn {
  /** Corta todo el turno: LLM, TTS y reproducción. */
  abort: AbortController;
  /** Corta solo la reproducción en curso (señal del VAD): el LLM y el TTS siguen, por si hay que retomar. */
  playback?: AbortController;
  /** `waiting` = esperando que el usuario termine de hablar (ahí no se corta nada: no empezó). */
  phase: 'waiting' | 'thinking' | 'speaking';
  /** Qué lo cortó: una frase transcripta (seguro) o solo la señal del VAD (puede ser ruido). */
  cutBy?: 'text' | 'signal';
}

/** Lo que una llamada le deja hacer a la charla con pci: cortar y transferir (IncomingCallsService). */
export interface CallControl {
  hangup(reason: EndReason): void;
  /**
   * `refer`: SIP REFER al interno. `bridge` (C71): llama al número por el trunk de /calls y, si
   * atiende, deja las dos puntas solas en el room. false si no se pudo (no atendió, rechazó, falla).
   */
  transfer(extension: string, via: TransferVia): Promise<boolean>;
}

/** Con pci (contrato §5): la llamada de este room y el estado de sus turnos remotos. */
interface RemoteCall {
  callId: string;
  info: CallInfo;
  control: CallControl;
  /** Falta el turno `start` (al atender). */
  startDue: boolean;
  /** Tras una respuesta con `awaitInput: false`, falta mandar `continue` (§5.4). */
  continueDue: boolean;
  /** Turno que se rehace con el próximo `user` (DA1): el usuario habló mientras se esperaba la respuesta. */
  supersedes?: string;
  /** No sale audio antes de que se resuelva: el teléfono todavía suena (C62). */
  ready: Promise<void>;
  /** Lo último que el usuario oyó de una respuesta de pci: `previous` del próximo turno y `lastSpoken` de call.ended. */
  lastSpoken?: Spoken;
  /** Turnos fallidos seguidos (timeout o error, §5.5). */
  failures: number;
  /** Respuestas committed que llegaron tarde: se ejecutan igual (C31). */
  late: VoiceTurnReply[];
  /**
   * C64: espera por silencio de la última respuesta (`noInputMs`, ya acotado). Sin timer = pausada
   * mientras el usuario habla. Se borra con cualquier entrada.
   */
  noInput?: { ms: number; timer?: NodeJS.Timeout };
  /** Venció la espera: falta mandar el turno `no_input`. */
  noInputDue: boolean;
  /** Avisos de espera ya dichos en la llamada (C65): no se repiten mientras queden otros. */
  waitTexts: WaitTextsUsed;
}

interface RoomState {
  route: VoiceRoute;
  /** Lo que el usuario dijo y todavía no se respondió. */
  pending: Pending[];
  /** El turno en curso; mientras exista, lo nuevo se acumula en `pending`. */
  running: Promise<void> | null;
  /** Espera de GLOBALVOICE_TURN_DEBOUNCE_MS antes de arrancar un turno. */
  debounce?: NodeJS.Timeout;
  turn?: Turn;
  history: ChatMessage[];
  /** Corte pendiente del bot tras speech_started (se cancela si llega speech_ended antes). */
  bargeInTimer?: NodeJS.Timeout;
  /** Desde cuándo el usuario está hablando según el VAD del STT (speech_started); 0 = callado. */
  userSpeakingSince: number;
  /**
   * Frases terminadas (speech_ended) cuya transcripción todavía no llegó. El VAD no espera a
   * Whisper, así que puede haber varias en camino: la de la frase anterior llega después del
   * speech_started (o el speech_ended) de la siguiente.
   */
  transcriptsDue: number;
  /** Hasta cuándo se esperan (epoch ms): GLOBALVOICE_TRANSCRIPT_WAIT_MS desde la última novedad. */
  transcriptDueBy: number;
  /** Quienes esperan que el usuario suelte la palabra: se despiertan en cada señal o transcripción. */
  waiters: Set<() => void>;
  /** La charla terminó (end): el turno en curso no se rehace ni deja nada en el historial. */
  closed: boolean;
  /** Con pci: la llamada (si no hay, con pci no se atiende nada en este room). */
  remote?: RemoteCall;
}

interface SayOptions {
  /** Respuesta que se dice sí o sí (committed, start, continue, avisos): no se rehace. */
  must?: boolean;
  /** false = aviso del voicebot (relleno, fallback): no va al historial ni a `previous`. */
  record?: boolean;
  /** Turno de pci que se está diciendo: lo oído queda como `previous`/`lastSpoken`. */
  turnId?: string;
  /** Aviso de espera (C65): si lo corta la señal del VAD no se retoma ni cuenta para C58. */
  notice?: boolean;
}

/**
 * Transcripción → LLM → TTS → audio en el room de LiveKit, todo en streaming
 * (docs/LATENCIA.md): el LLM entrega el texto de a pedazos, cada oración completa va al
 * TTS (la siguiente en paralelo con la anterior), el TTS devuelve PCM de a pedazos y el bot,
 * que queda conectado al room (BotVoiceService), lo reproduce a medida que llega. El bot
 * empieza a hablar con la primera oración, sin esperar la respuesta ni el audio enteros.
 *
 * El bot escucha en un room (el del STT) y habla en otro: `route.listen` / `route.speak`.
 * La conversación (historial y turnos) se lleva por room de escucha.
 *
 * Turnos: el STT corta la frase en cada pausa, así que lo que llega mientras el bot
 * piensa o habla se acumula y, al liberarse, va todo junto al LLM como un solo turno
 * (no una respuesta por fragmento). Con GLOBALVOICE_TURN_DEBOUNCE_MS > 0 además se espera
 * ese silencio antes de arrancar, para juntar una frase cortada aunque el bot esté libre.
 *
 * Interrupción (barge-in, GLOBALVOICE_BARGE_IN): si llega una frase mientras hay un turno en
 * curso, se corta todo. Si el bot todavía estaba pensando, lo nuevo se junta con lo anterior
 * y el turno arranca de nuevo. Si ya estaba hablando, se calla en el acto y al historial va
 * solo lo que se llegó a oír, para que el LLM sepa que lo cortaron.
 * GLOBALVOICE_BARGE_IN_MIN_WORDS evita que un "ajá" o un "sí" corte al bot.
 *
 * Señales de voz del VAD (speechSignal): llegan antes que el texto, y el VAD no espera a Whisper:
 * el speech_started de una frase puede llegar antes que la transcripción de la anterior. Por eso
 * se cuentan las frases terminadas que esperan su texto (transcriptsDue). speech_started mientras
 * el bot habla → se calla ya, pero solo la reproducción: si después no llega texto (era
 * ruido), retoma donde quedó (GLOBALVOICE_RESUME_REWIND_MS, GLOBALVOICE_MAX_RESUMES). Mientras el
 * usuario habla, y tras speech_ended hasta que llega su transcripción (máx.
 * GLOBALVOICE_TRANSCRIPT_WAIT_MS), el bot no arranca un turno ni empieza a hablar.
 *
 * El historial vive en memoria: se pierde al reiniciar la API.
 */
/** Pasadas del LLM si degenera (caracteres no latinos) antes de completar una oración: un reintento. */
const LLM_FOREIGN_ATTEMPTS = 2;
/**
 * Palabras en inglés distintas a partir de las cuales una oración se descarta y se corta el LLM
 * (C49). Con una o dos (un nombre propio, un término técnico) solo se loguea.
 */
const ENGLISH_CUT_WORDS = 3;
/** Pausa entre un aviso de espera y la respuesta, para que no suenen pegados. */
const FILLER_GAP_MS = 250;
/** Margen sobre el `expectedMs` de un progress de pci antes de dar el turno por vencido (C65). */
const PROGRESS_MARGIN_MS = 1000;

/**
 * Con GLOBALBOT_URL los turnos los decide pci (contrato §5, H3): cada turno va por RPC (`globalvoice.turn`) y
 * el voicebot dice lo que pci responde (`say` literal/guided/delegate, `hangup`, `transfer`).
 * El voicebot nunca inventa el próximo paso (DA11): sin pci, avisa y corta. La charla libre
 * (LLM con el historial) queda solo para el modo local.
 */
@Injectable()
export class ConversationService implements OnModuleInit {
  private readonly logger = new Logger(ConversationService.name);
  private readonly rooms = new Map<string, RoomState>();

  constructor(
    private readonly config: VoicebotConfig,
    private readonly llm: VoiceLlmService,
    private readonly tts: TtsService,
    private readonly voice: BotVoiceService,
    private readonly turns: VoiceTurnClient,
    private readonly literals: GreetingService,
  ) {}

  onModuleInit(): void {
    this.turns.onLate((callId, reply) => this.executeLate(callId, reply));
    this.turns.onAlive((callId) => this.pciAlive(callId));
  }

  /**
   * Con pci: la llamada quedó atendida. Manda el turno `start` (su respuesta es el saludo) y, de
   * ahí en más, cada turno de este room va a pci. `call.started` sale junto con el start.
   *
   * Se llama al atender: mientras pci, el LLM y el TTS arman el saludo, la voz del bot entra al
   * room y el que llama se suscribe (si no, se pierde el principio). `ready`: no sale audio antes
   * (cuando LiveKit atendió de verdad, C62).
   */
  startCall(route: VoiceRoute, callId: string, info: CallInfo, control: CallControl, startedAt = new Date(), ready: Promise<void> = Promise.resolve()): void {
    const state = this.state(route);
    state.route = route;
    state.remote = { callId, info, control, startDue: true, continueDue: false, failures: 0, late: [], ready, noInputDue: false, waitTexts: { used: new Set() } };
    this.turns.callStarted(callId, info, startedAt);
    void this.voice.prepare(route.speak, this.tts.streamSampleRate);
    this.start(state);
  }

  /** Lo último que se oyó de una respuesta de pci en este room (para `call.ended`). */
  lastSpoken(listenRoom: string): Spoken | null {
    return this.rooms.get(listenRoom)?.remote?.lastSpoken ?? null;
  }

  /** Respuesta committed que llegó después del timeout: se ejecuta si la llamada sigue (C31). */
  private executeLate(callId: string, reply: VoiceTurnReply): void {
    const state = [...this.rooms.values()].find((candidate) => candidate.remote?.callId === callId);
    if (!state?.remote || state.closed) return;
    this.cancelNoInput(state.remote);
    state.remote.late.push(reply);
    this.start(state);
  }

  /**
   * C69: una respuesta tardía sin error prueba que pci está vivo, solo lento: las fallas seguidas
   * vuelven a 0 y un turno vencido más no corta la llamada como si pci se hubiera caído.
   */
  private pciAlive(callId: string): void {
    const state = [...this.rooms.values()].find((candidate) => candidate.remote?.callId === callId);
    if (!state?.remote || state.closed || state.remote.failures === 0) return;
    this.logger.log(`[${state.route.listen}] pci respondió tarde: está vivo, fallas seguidas de ${state.remote.failures} a 0`);
    state.remote.failures = 0;
  }

  /** C64: tope de `noInputMs`. Protegido para los tests. */
  protected noInputBounds: [min: number, max: number] = [3000, 30000];

  /** Arranca (o reinicia entera) la espera por silencio. */
  private armNoInput(state: RoomState, remote: RemoteCall, ms: number, delayMs = 0): void {
    clearTimeout(remote.noInput?.timer);
    const timer = setTimeout(() => {
      if (state.closed || remote.noInput?.timer !== timer) return;
      remote.noInput = undefined;
      remote.noInputDue = true;
      this.logger.log(`[${state.route.listen}] ${ms} ms sin respuesta del usuario: turno no_input`);
      this.start(state);
    }, delayMs + ms);
    remote.noInput = { ms, timer };
  }

  /** Cualquier entrada (o otro turno, o el fin de la llamada) cancela la espera por silencio. */
  private cancelNoInput(remote: RemoteCall | undefined): void {
    if (!remote?.noInput) return;
    clearTimeout(remote.noInput.timer);
    remote.noInput = undefined;
  }

  /**
   * Encola lo dicho y vuelve al toque: LLM + TTS + reproducción tardan segundos.
   * `onSettled` avisa cuando el turno que lo incluye terminó (el consumer AMQP hace ahí el ack).
   *
   * Devuelve false si se descartó (texto vacío o eco del propio bot); entonces `onSettled` no se llama.
   */
  enqueue(route: VoiceRoute, event: TranscriptEvent, onSettled?: () => void): boolean {
    const text = event.text.trim();
    if (!text) return false;

    const state = this.state(route);
    if (this.config.globalbotMode && !state.remote) {
      this.logger.warn(`[${route.listen}] con pci solo se atienden llamadas (no hay una en este room): descartado "${text.slice(0, 80)}"`);
      return false;
    }

    state.route = route;
    state.pending.push({ text, onSettled, receivedAt: Date.now(), transcribedAt: Date.parse(event.timestamp) });
    // Llegó una de las transcripciones que se esperaban. Si quedan otras en camino, se las sigue
    // esperando (GLOBALVOICE_TRANSCRIPT_WAIT_MS desde ahora: el STT está avanzando).
    state.transcriptsDue = Math.max(0, state.transcriptsDue - 1);
    state.transcriptDueBy = state.transcriptsDue > 0 ? Date.now() + this.transcriptWaitMs : 0;
    this.cancelNoInput(state.remote);
    this.schedule(state, `"${text.slice(0, 80)}"`, this.interrupts(text), true);
    return true;
  }

  /**
   * Tecla del que llama (C57). Interrumpe como una frase ya transcripta, sin
   * GLOBALVOICE_BARGE_IN_MIN_WORDS, y entra como pendiente del turno. Con pci va como `dtmf` del
   * turno `user`; en modo local, como el dígito en texto. Devuelve false si se descartó.
   */
  dtmf(route: VoiceRoute, digit: string): boolean {
    const state = this.state(route);
    if (this.config.globalbotMode && !state.remote) return false;
    state.route = route;
    const now = Date.now();
    state.pending.push(state.remote ? { text: '', dtmf: digit, receivedAt: now, transcribedAt: now } : { text: digit, receivedAt: now, transcribedAt: now });
    this.cancelNoInput(state.remote);
    this.schedule(state, `la tecla ${digit}`, this.bargeInEnabled, false);
    return true;
  }

  /**
   * Algo nuevo en `pending`: si hay un turno en curso se suma al próximo (y, si `interrupts`, se
   * corta el actual para que sea ya); si no, arranca un turno (tras GLOBALVOICE_TURN_DEBOUNCE_MS si
   * `debounce`).
   */
  private schedule(state: RoomState, what: string, interrupts: boolean, debounce: boolean): void {
    this.wake(state);
    if (state.running) {
      const turn = state.turn;
      // Con pci, mientras se espera (o se genera) una respuesta no se corta nada: se decide
      // cuando llega (C31). Solo se calla al bot si ya está hablando.
      const cuttable = state.remote ? turn?.phase === 'speaking' : turn?.phase !== 'waiting';
      if (turn && cuttable && !turn.abort.signal.aborted && interrupts) {
        const doing = turn.phase === 'speaking' ? 'hablaba' : 'pensaba';
        this.logger.log(`[${state.route.listen}] interrupción mientras el bot ${doing}: ${what}`);
        turn.cutBy = 'text';
        turn.abort.abort();
      }
      return;
    }

    const debounceMs = debounce ? Number(this.config.get<string>('GLOBALVOICE_TURN_DEBOUNCE_MS', '0')) : 0;
    if (debounceMs > 0) {
      clearTimeout(state.debounce);
      state.debounce = setTimeout(() => this.start(state), debounceMs);
    } else {
      clearTimeout(state.debounce);
      this.start(state);
    }
  }

  /**
   * El bot habla primero (saludo al entrar). Va como un turno más: se puede interrumpir,
   * queda en el historial para que el LLM sepa que ya saludó, y lo que el usuario diga
   * mientras tanto se responde después. Si el room ya tiene un turno en curso, no saluda.
   */
  greet(route: VoiceRoute, load: () => Promise<{ text: string; audio: PcmAudio }>): boolean {
    const state = this.state(route);
    if (state.running) return false;
    state.route = route;

    const turn: Turn = { abort: new AbortController(), phase: 'thinking' };
    state.turn = turn;
    state.running = (async () => {
      try {
        const { text, audio } = await load();
        if (!turn.abort.signal.aborted) await this.say(route, state, null, ReplyAudio.complete(text, audio), turn);
      } catch (error) {
        this.logger.error(`[${route.listen}] no se pudo saludar: ${(error as Error).message}`);
      } finally {
        state.turn = undefined;
      }
    })().finally(() => {
      state.running = null;
      this.start(state); // lo que se dijo durante el saludo
    });
    return true;
  }

  /**
   * Señal del VAD del STT: el usuario empezó a hablar (confirmado tras STT_SPEECH_CONFIRM_MS
   * de voz) o se calló. Llega antes que su transcripción.
   */
  speechSignal(route: VoiceRoute, kind: 'speech_started' | 'speech_ended'): void {
    const state = this.state(route);

    if (kind === 'speech_started') {
      const since = Date.now();
      state.userSpeakingSince = since;
      // C64: mientras habla, la espera por silencio queda en pausa.
      const noInput = state.remote?.noInput;
      if (noInput) {
        clearTimeout(noInput.timer);
        noInput.timer = undefined;
      }
      // Qué es ruido lo decide el VAD del STT: speech_started sale recién tras
      // STT_SPEECH_CONFIRM_MS de voz sostenida, así que acá se obedece en el acto.
      // GLOBALVOICE_BARGE_IN_SPEECH_MS > 0 agrega un margen propio: si en ese tiempo llega
      // speech_ended, el bot sigue.
      const turn = state.turn;
      if (turn?.phase === 'speaking' && !turn.abort.signal.aborted && this.bargeInEnabled) {
        const cut = () => {
          state.bargeInTimer = undefined;
          if (state.turn !== turn || turn.phase !== 'speaking' || turn.abort.signal.aborted) return;
          if (state.userSpeakingSince !== since) return; // se calló (o es otra frase)
          this.logger.log(`[${route.listen}] el usuario está hablando: el bot se calla`);
          turn.cutBy = 'signal';
          turn.playback?.abort(); // solo el audio: si era ruido, retoma
        };
        clearTimeout(state.bargeInTimer);
        const marginMs = Number(this.config.get<string>('GLOBALVOICE_BARGE_IN_SPEECH_MS', '0'));
        if (marginMs > 0) state.bargeInTimer = setTimeout(cut, marginMs);
        else cut();
      }
    } else {
      clearTimeout(state.bargeInTimer);
      state.bargeInTimer = undefined;
      state.userSpeakingSince = 0;
      state.transcriptsDue += 1;
      state.transcriptDueBy = Date.now() + this.transcriptWaitMs;
      // C64: si no llega texto (era ruido), la espera arranca entera después de esperar la
      // transcripción. Si llega, enqueue la cancela.
      const remote = state.remote;
      if (remote?.noInput) this.armNoInput(state, remote, remote.noInput.ms, this.transcriptWaitMs);
    }
    this.wake(state);
  }

  /** Olvida el historial de un room de escucha: arranca una conversación nueva. */
  reset(room: string): void {
    this.rooms.get(room)?.history.splice(0);
  }

  /**
   * La charla terminó (colgaron): corta lo que esté en curso, descarta lo pendiente y olvida
   * el historial. Lo que llegue después arranca una conversación nueva.
   */
  end(room: string): void {
    const state = this.rooms.get(room);
    if (!state) return;
    this.rooms.delete(room);
    state.closed = true;
    clearTimeout(state.debounce);
    clearTimeout(state.bargeInTimer);
    this.cancelNoInput(state.remote);
    for (const p of state.pending.splice(0)) p.onSettled?.();
    state.turn?.abort.abort();
    this.wake(state);
  }

  /** Espera a que termine lo encolado en un room. Para los tests. */
  async idle(room: string): Promise<void> {
    const state = this.rooms.get(room);
    while (state?.running) await state.running;
  }

  private get transcriptWaitMs(): number {
    return Number(this.config.get<string>('GLOBALVOICE_TRANSCRIPT_WAIT_MS', '3000'));
  }

  private get bargeInEnabled(): boolean {
    return ['true', '1', 'yes', 'on'].includes(this.config.get<string>('GLOBALVOICE_BARGE_IN', 'true').trim().toLowerCase());
  }

  private interrupts(text: string): boolean {
    const minWords = Number(this.config.get<string>('GLOBALVOICE_BARGE_IN_MIN_WORDS', '2'));
    return this.bargeInEnabled && text.split(/\s+/).filter(Boolean).length >= minWords;
  }

  /**
   * Cuánto falta para que el usuario "suelte la palabra": mientras habla (con tope
   * GLOBALVOICE_SPEECH_HOLD_MAX_MS por si se pierde el speech_ended) y, tras callarse, hasta
   * que llega su transcripción. 0 = el bot puede hablar.
   */
  private floorWaitMs(state: RoomState): number {
    const now = Date.now();
    if (state.userSpeakingSince) {
      const until = state.userSpeakingSince + Number(this.config.get<string>('GLOBALVOICE_SPEECH_HOLD_MAX_MS', '15000'));
      if (until > now) return until - now;
    }
    // Venció la espera: lo que no llegó era ruido (el STT lo descartó) o viene muy atrasado.
    if (state.transcriptDueBy <= now) state.transcriptsDue = 0;
    return Math.max(0, state.transcriptDueBy - now);
  }

  /** Espera a que el usuario termine (o a que se cumpla `stopWhen`). Devuelve true si tuvo que esperar. */
  private async waitForFloor(state: RoomState, signal: AbortSignal, stopWhen?: () => boolean): Promise<boolean> {
    let waited = false;
    for (let wait = this.floorWaitMs(state); wait > 0 && !signal.aborted && !stopWhen?.(); wait = this.floorWaitMs(state)) {
      if (!waited) this.logger.log(`[${state.route.listen}] el usuario está hablando: espero para no pisarlo`);
      waited = true;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          state.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, wait);
        signal.addEventListener('abort', done);
        state.waiters.add(done);
      });
    }
    return waited;
  }

  private wake(state: RoomState): void {
    for (const waiter of [...state.waiters]) waiter();
  }

  private start(state: RoomState): void {
    state.debounce = undefined;
    if (state.closed || state.running || !this.hasWork(state)) return;
    state.running = this.drain(state).finally(() => {
      state.running = null;
    });
  }

  private hasWork(state: RoomState): boolean {
    const remote = state.remote;
    return state.pending.length > 0 || Boolean(remote && (remote.startDue || remote.continueDue || remote.noInputDue || remote.late.length > 0));
  }

  /** Responde turno tras turno; cada turno junta todo lo que se acumuló hasta ese momento. */
  private async drain(state: RoomState): Promise<void> {
    while (this.hasWork(state) && !state.closed) {
      const turn: Turn = { abort: new AbortController(), phase: 'waiting' };
      state.turn = turn;
      // Si el usuario sigue hablando, que termine: lo que diga entra en este mismo turno.
      // (Sin await si no hace falta: el turno arranca en el acto, como sin señales.)
      if (this.floorWaitMs(state) > 0) await this.waitForFloor(state, turn.abort.signal);
      if (state.remote) {
        try {
          await this.remoteStep(state, state.remote, turn);
        } finally {
          state.turn = undefined;
        }
        continue;
      }
      turn.phase = 'thinking';

      const batch = state.pending.splice(0);
      if (state.closed || batch.length === 0) {
        state.turn = undefined;
        break;
      }
      const text = batch.map((p) => p.text).join(' ');
      if (batch.length > 1) this.logger.log(`[${state.route.listen}] ${batch.length} fragmentos en un turno: "${text.slice(0, 120)}"`);

      let restart = false;
      try {
        const clock = new TurnClock(batch[0].receivedAt, batch[0].transcribedAt);
        restart = (await this.reply(state.route, state, text, turn, clock)) === 'restart';
        if (!restart) this.logger.log(`[${state.route.listen}] tiempos: ${clock.summary()}`);
      } catch (error) {
        // Abortado a mitad del LLM/TTS: no es un error, el turno se rehace con lo nuevo.
        restart = turn.abort.signal.aborted;
        if (!restart) this.logger.error(`[${state.route.listen}] no se pudo responder: ${(error as Error).message}`);
      } finally {
        state.turn = undefined;
        // Lo que no se llegó a contestar vuelve adelante y se junta con lo que lo interrumpió.
        if (restart && !state.closed) state.pending.unshift(...batch);
        else for (const p of batch) p.onSettled?.();
      }
    }
  }

  /**
   * Genera la respuesta (LLM → oraciones → TTS, en paralelo con la reproducción) y la dice.
   * 'restart' si lo cortaron antes de que el usuario oyera algo: el turno se rehace.
   */
  private async reply(route: VoiceRoute, state: RoomState, text: string, turn: Turn, clock: TurnClock): Promise<'done' | 'restart'> {
    clock.mark('inicio');
    const signal = turn.abort.signal;
    // La producción se corta también cuando la respuesta queda vieja aunque el turno siga.
    const production = new AbortController();
    const audio = new ReplyAudio(this.tts.streamSampleRate);
    const messages: ChatMessage[] = [...state.history, { role: 'user', content: text }];
    const producing = this.produce(route, messages, audio, AbortSignal.any([signal, production.signal]), clock).then(
      () => audio.finish(),
      (error: unknown) => {
        if (!signal.aborted && !production.signal.aborted && audio.total > 0) {
          this.logger.warn(`[${route.listen}] la respuesta quedó a medias: ${(error as Error).message}`);
        }
        audio.finish(error as Error);
      },
    );

    try {
      await audio.waitForAudio(signal);
      if (signal.aborted) return 'restart';
      if (audio.total === 0) {
        if (audio.error) throw audio.error;
        this.logger.warn(`[${route.listen}] el LLM no devolvió texto para "${text.slice(0, 80)}"`);
        return 'done';
      }
      return await this.say(route, state, text, audio, turn, clock);
    } finally {
      production.abort();
      await producing;
    }
  }

  /**
   * LLM en streaming → oraciones → TTS en streaming → `audio`. El TTS de cada oración arranca
   * apenas el LLM la completa (en paralelo con la anterior) y su audio se escribe en orden.
   * Si el LLM degenera (chino, etc.), se dice solo hasta la última oración completa; si no había
   * ninguna, se le pide la respuesta una vez más.
   */
  private async produce(
    route: VoiceRoute,
    messages: ChatMessage[],
    audio: ReplyAudio,
    signal: AbortSignal,
    clock: TurnClock,
    extraSystem?: string,
    temperature?: number,
  ): Promise<void> {
    for (let attempt = 1; attempt <= LLM_FOREIGN_ATTEMPTS && !signal.aborted; attempt++) {
      const { said, cut, why } = await this.produceOnce(route, messages, audio, signal, clock, extraSystem, temperature);
      if (cut === undefined) return;
      const retry = said === 0 && attempt < LLM_FOREIGN_ATTEMPTS;
      this.logger.warn(
        `[${route.listen}] ${why} en la respuesta del LLM: "${cut.slice(0, 200)}". ` +
          (retry ? 'No quedó ninguna oración completa: se le pide de nuevo' : `Se dice solo hasta la última oración completa (${said})`),
      );
      if (!retry) return;
    }
  }

  /**
   * Una pasada de LLM → oraciones → TTS. En el primer carácter fuera del castellano deja de leer
   * el LLM y corta la conexión; devuelve cuántas oraciones mandó al TTS y lo recibido hasta ahí.
   */
  private async produceOnce(
    route: VoiceRoute,
    messages: ChatMessage[],
    audio: ReplyAudio,
    signal: AbortSignal,
    clock: TurnClock,
    extraSystem?: string,
    temperature?: number,
  ): Promise<{ said: number; cut?: string; why?: string }> {
    const stop = new AbortController();
    const llm = this.llm.stream(messages, AbortSignal.any([signal, stop.signal]), extraSystem, temperature);
    let cut: string | undefined;
    let why = 'caracteres no latinos';
    const guarded = untilForeignScript(llm, (received) => (cut = received));
    const deltas = (async function* () {
      for await (const delta of guarded) {
        clock.mark('llm 1ª palabra');
        yield delta;
      }
    })();

    let said = 0;
    let previous: Promise<void> = Promise.resolve();
    try {
      for await (const sentence of splitSentences(deltas, undefined, () => cut !== undefined)) {
        const english = englishWords(sentence);
        if (english.length >= ENGLISH_CUT_WORDS) {
          // Una oración en inglés (el TTS además la lee con acento inglés): se corta acá, como los
          // caracteres no latinos; si no se dijo nada todavía, se le pide la respuesta otra vez.
          cut = sentence;
          why = `oración en inglés (${english.join(', ')})`;
          break;
        }
        said++;
        clock.mark('llm 1ª oración');
        // Una o dos palabras sueltas: solo se mide. El TTS lee la oración con acento inglés.
        if (english.length) this.logger.warn(`[${route.listen}] palabras en inglés (${english.join(', ')}): "${sentence}"`);
        const speech = eager(this.tts.stream(sentence, signal));
        const before = previous;
        previous = (async () => {
          await before;
          const start = audio.total;
          for await (const pcm of speech) {
            clock.mark('tts 1er audio');
            audio.append(pcm);
          }
          audio.endSegment(sentence, start);
        })();
        previous.catch(() => undefined); // se espera abajo; esto evita el "unhandled rejection"
      }
    } finally {
      // Lo que quedaba del LLM ya no se lee: se cierra la conexión.
      if (cut !== undefined) stop.abort();
      await previous;
    }
    return { said, cut, why };
  }

  /**
   * Un paso con pci (contrato §5): ejecuta una respuesta committed tardía, o manda el turno que
   * corresponda (`start`, `continue` o `user` con lo acumulado) y dice lo que pci responde.
   */
  private async remoteStep(state: RoomState, remote: RemoteCall, turn: Turn): Promise<void> {
    const late = remote.late.shift();
    if (late) {
      await this.execute(state, remote, turn, late, null, 'continue', new TurnClock(Date.now(), Date.now()));
      return;
    }
    if (remote.startDue) {
      remote.startDue = false;
      await this.remoteTurn(state, remote, turn, 'start', null, new TurnClock(Date.now(), Date.now()));
      return;
    }
    if (remote.continueDue) {
      remote.continueDue = false;
      await this.remoteTurn(state, remote, turn, 'continue', null, new TurnClock(Date.now(), Date.now()));
      return;
    }
    if (remote.noInputDue) {
      remote.noInputDue = false;
      // Si mientras tanto el usuario dijo algo, va eso como `user` y no hace falta el no_input.
      if (state.pending.length === 0) {
        await this.remoteTurn(state, remote, turn, 'no_input', null, new TurnClock(Date.now(), Date.now()));
        return;
      }
    }

    const batch = state.pending.splice(0);
    // La llamada terminó mientras se esperaba al usuario (`end` vacía `pending`): no hay turno.
    if (state.closed || batch.length === 0) return;
    const text = batch
      .filter((p) => p.dtmf === undefined)
      .map((p) => p.text)
      .join(' ');
    // Una tecla por turno (C57). Si hay varias es que el turno se rehace (supersedes) o que se
    // apretaron mientras el bot hablaba: vale la última, como un usuario que se corrige.
    const keys = batch.flatMap((p) => (p.dtmf === undefined ? [] : [p.dtmf]));
    const dtmf = keys.at(-1);
    if (keys.length > 1) this.logger.log(`[${state.route.listen}] teclas ${keys.join(', ')} en un turno: va la última (${dtmf})`);
    const fragments = batch.length - keys.length;
    if (fragments > 1) this.logger.log(`[${state.route.listen}] ${fragments} fragmentos en un turno: "${text.slice(0, 120)}"`);
    let restart = false;
    try {
      const clock = new TurnClock(batch[0].receivedAt, batch[0].transcribedAt);
      restart = (await this.remoteTurn(state, remote, turn, 'user', text, clock, dtmf)) === 'restart';
    } catch (error) {
      this.logger.error(`[${state.route.listen}] no se pudo responder: ${(error as Error).message}`);
    } finally {
      // Rehecho con supersedes: lo que se mandó vuelve adelante y se junta con lo nuevo.
      if (restart && !state.closed) state.pending.unshift(...batch);
      else for (const p of batch) p.onSettled?.();
    }
  }

  /**
   * Manda un turno a pci y dice la respuesta. Mientras espera: avisos desde los
   * GLOBALVOICE_FILLER_AFTER_MS (C65) y fallback a los GLOBALVOICE_TURN_TIMEOUT_MS (§5.5), que cada
   * `progress` de pci estira hasta GLOBALVOICE_TURN_TIMEOUT_MAX_MS. 'restart' = el
   * usuario habló mientras tanto y la respuesta no era committed: se rehace con `supersedes`.
   * `dtmf`: tecla del turno `user` (C57); con tecla, `text` vacío no se manda.
   */
  private async remoteTurn(
    state: RoomState,
    remote: RemoteCall,
    turn: Turn,
    kind: TurnKind,
    text: string | null,
    clock: TurnClock,
    dtmf?: string,
  ): Promise<'done' | 'restart'> {
    clock.mark('inicio');
    this.cancelNoInput(remote);
    const turnId = this.turns.newTurnId();
    const supersedes = kind === 'user' ? remote.supersedes : undefined;
    if (kind === 'user') remote.supersedes = undefined;
    const sentAt = Date.now();
    const notices = this.waitNotices(state, remote, sentAt);
    const limit: Deadline = { at: sentAt + this.turnTimeoutMs };
    const maxAt = sentAt + Math.max(this.turnTimeoutMs, Number(this.config.get<string>('GLOBALVOICE_TURN_TIMEOUT_MAX_MS', '20000')));
    let waiting = true;
    // C65: pci entró a un paso lento. Los avisos pasan a ser de ese motivo y el límite se corre a
    // lo que puede tardar ese paso, sin pasar del tope desde que se mandó el turno.
    const onProgress = (progress: TurnProgress) => {
      if (!waiting || progress.turnId !== turnId || state.closed) return;
      notices.progress(progress.reason, progress.label);
      const at = progress.expectedMs ? Math.min(maxAt, Date.now() + progress.expectedMs + PROGRESS_MARGIN_MS) : limit.at;
      if (at > limit.at) {
        limit.at = at;
        limit.moved?.();
      }
      this.logger.log(
        `[${state.route.listen}] pci avisa: ${progress.reason || '?'}${progress.label ? ` (${progress.label})` : ''}` +
          `${progress.expectedMs ? `, hasta ${progress.expectedMs} ms` : ''}; espero hasta ${limit.at - sentAt} ms`,
      );
    };
    const { correlationId, reply } = this.turns.request({
      callId: remote.callId,
      turnId,
      kind,
      ...(text !== null && (text || !dtmf) ? { text } : {}),
      ...(dtmf ? { dtmf } : {}),
      call: remote.info,
      ...(remote.lastSpoken ? { previous: remote.lastSpoken } : {}),
      ...(supersedes ? { supersedes } : {}),
    }, onProgress);
    // Para el LLM de voz y el historial, la tecla va escrita junto con lo dicho.
    const userText = dtmf ? [text, `(marcó la tecla ${dtmf})`].filter(Boolean).join(' ') : text;
    turn.phase = 'waiting'; // con pci no se corta mientras se espera (C31)

    const answer = await this.waitReply(state, reply, limit);
    waiting = false;
    if (answer === 'closed') {
      notices.cancel();
      this.turns.abandon(correlationId);
      return 'done';
    }
    clock.mark('pci');
    if (answer === 'timeout' || answer.error) {
      notices.cancel();
      await notices.done;
      if (answer === 'timeout') {
        this.turns.abandon(correlationId);
        this.logger.warn(`[${state.route.listen}] pci no respondió el turno ${kind} en ${limit.at - sentAt} ms`);
      } else {
        this.logger.warn(`[${state.route.listen}] pci respondió el turno ${kind} con error: ${answer.error}`);
      }
      await this.failed(state, remote, turn, kind);
      return 'done';
    }

    remote.failures = 0;
    // El usuario habló mientras se esperaba: si la respuesta no tuvo efectos, se rehace con todo junto.
    // Un `no_input` se rehace como `user` si la persona habló mientras tanto (C64).
    const supersedable = (kind === 'user' || kind === 'no_input') && !answer.committed;
    if (supersedable && state.pending.length > 0) {
      notices.cancel();
      await notices.done;
      remote.supersedes = turnId;
      this.logger.log(`[${state.route.listen}] el usuario habló mientras pci respondía: rehago el turno ${turnId} con todo junto`);
      return 'restart';
    }
    // C65 (cambia C49): los avisos siguen mientras el LLM de voz y el TTS arman la respuesta,
    // hasta que hay audio; ya genéricos, porque el paso lento de pci terminó.
    notices.answered();
    const result = await this.execute(state, remote, turn, answer, userText, kind, clock, notices);
    if (result === 'restart' && supersedable) {
      remote.supersedes = turnId;
      return 'restart';
    }
    if (kind === 'user') this.logger.log(`[${state.route.listen}] tiempos: ${clock.summary()}`);
    return 'done';
  }

  /**
   * Dice las `say` de una respuesta de pci (en un solo audio, así el barge-in y la retoma andan
   * igual) y después hace `transfer`/`hangup`, o pide `continue` si `awaitInput` es false.
   */
  private async execute(
    state: RoomState,
    remote: RemoteCall,
    turn: Turn,
    answer: VoiceTurnReply,
    userText: string | null,
    kind: TurnKind,
    clock: TurnClock,
    notices?: Notices,
  ): Promise<'done' | 'restart'> {
    const route = state.route;
    const must = answer.committed || (kind !== 'user' && kind !== 'no_input');
    const says = answer.actions.filter((action) => action.type === 'say');
    let result: 'done' | 'restart' = 'done';
    if (says.length > 0) {
      turn.phase = 'thinking';
      const audio = new ReplyAudio(this.tts.streamSampleRate);
      notices?.attach(audio); // si la respuesta ya tiene audio, no arranca otro aviso
      const production = new AbortController();
      const signal = AbortSignal.any([turn.abort.signal, production.signal]);
      const producing = this.produceActions(state, says, userText, kind, audio, signal, clock).then(
        () => audio.finish(),
        (error: unknown) => audio.finish(error as Error),
      );
      try {
        await audio.waitForAudio(signal);
        notices?.cancel();
        await notices?.done;
        if (audio.total > 0) {
          result = await this.say(route, state, userText, audio, turn, clock, { must, turnId: answer.turnId });
        } else if (audio.error) {
          this.logger.error(`[${route.listen}] no se pudo decir la respuesta de pci: ${audio.error.message}`);
        }
      } finally {
        production.abort();
        await producing;
      }
      if (result === 'restart' && !must) return 'restart';
    } else {
      notices?.cancel();
      await notices?.done;
    }

    if (state.closed) return 'done';
    const transfer = answer.actions.find((action) => action.type === 'transfer');
    if (transfer) {
      // C70/DA18: `announce` se acepta y no se dice (transferencia atendida diferida). No se loguea.
      // C71: `via` elige REFER ciego (interno de la central) o puente (número externo).
      const via = transfer.via ?? 'refer';
      const announce = transfer.announce?.trim() ? ', announce ignorado (DA18)' : '';
      this.logger.log(`[${route.listen}] pci pide transferir al ${transfer.extension} (${via}${announce})`);
      if (await remote.control.transfer(transfer.extension, via)) return 'done';
      // pci ya cerró la conversación (el transfer termina el flujo): quedarse esperando al usuario
      // no lleva a nada. C70: el `failText` de la acción y corte `bot_hangup`; sin él (pci viejo),
      // el aviso de pci caído y `error`, como antes. El error SIP lo loguea IncomingCalls.
      const failText = transfer.failText?.trim();
      this.logger.error(
        `[${route.listen}] falló la transferencia al ${transfer.extension}: ${failText ? 'failText' : 'aviso de pci caído'} y corte`,
      );
      await this.sayFixed(state, turn, failText || this.config.get<string>('GLOBALVOICE_GLOBALBOT_DOWN_TEXT', ''));
      await this.hangupTail(turn);
      if (!state.closed) remote.control.hangup(failText ? 'bot_hangup' : 'error');
      return 'done';
    }
    if (answer.actions.some((action) => action.type === 'hangup')) {
      this.logger.log(`[${route.listen}] pci pide cortar`);
      await this.hangupTail(turn);
      if (!state.closed) remote.control.hangup('bot_hangup');
      return 'done';
    }
    if (!answer.awaitInput && !transfer) remote.continueDue = true;
    // C64: la espera por silencio arranca ahora, que terminó de sonar la respuesta.
    if (answer.awaitInput && answer.noInputMs !== undefined && !state.closed) {
      const [min, max] = this.noInputBounds;
      this.armNoInput(state, remote, Math.min(max, Math.max(min, answer.noInputMs)));
    }
    return 'done';
  }

  /** Escribe en `audio` cada `say`: literal pregrabado, guided o delegate por el LLM de voz (§5.4). */
  private async produceActions(
    state: RoomState,
    says: TurnAction[],
    userText: string | null,
    kind: TurnKind,
    audio: ReplyAudio,
    signal: AbortSignal,
    clock: TurnClock,
  ): Promise<void> {
    const route = state.route;
    for (const action of says) {
      if (signal.aborted || action.type !== 'say') return;
      if (action.mode === 'literal') {
        const start = audio.total;
        if (await this.literals.isRecorded(action.text)) {
          const pcm = await this.literals.literal(action.text);
          if (signal.aborted) return;
          audio.append(pcm.samples);
          clock.mark('tts 1er audio');
        } else {
          // Sin grabar (C60): pedirlo entero tarda ~3 s; en streaming suena en ~1 s. Tal cual, sin
          // LLM ni partir en oraciones. Se graba aparte solo si es un texto fijo de los flujos (uno
          // con lo que dijo el usuario no se guarda en disco).
          this.literals.remember(action.text);
          for await (const pcm of this.tts.stream(action.text, signal)) {
            clock.mark('tts 1er audio');
            audio.append(pcm);
          }
          if (signal.aborted) return;
        }
        audio.endSegment(action.text, start);
        continue;
      }
      // El historial inmediato del voicebot + lo que dijo el usuario; sin texto (start, continue)
      // un mensaje que solo marca el momento, porque el LLM necesita un turno del usuario.
      const messages: ChatMessage[] = [
        ...state.history,
        { role: 'user', content: userText ?? (kind === 'start' ? '(Atendiste la llamada.)' : '(Seguí.)') },
      ];
      let extra: string;
      // C73: la temperatura del nodo de pci, solo en `delegate`; sin ella, la del proveedor.
      let temperature: number | undefined;
      if (action.mode === 'guided') {
        extra =
          `Lo que tenés que comunicar ahora (es una indicación del flujo de atención: decilo con tus palabras, no la leas): ${action.instruction}` +
          (action.facts && Object.keys(action.facts).length ? `\nDatos para usar: ${JSON.stringify(action.facts)}` : '');
      } else {
        if (action.context) this.logger.log(`[${route.listen}] delegate con context de ${action.context.length} caracteres`);
        extra = [action.systemPrompt, action.context ? `Información de referencia (fuente de verdad):\n${action.context}` : '']
          .filter(Boolean)
          .join('\n\n');
        temperature = action.temperature;
      }
      await this.produce(route, messages, audio, signal, clock, extra || undefined, temperature);
    }
  }

  /** Turno que venció o volvió con error: fallback, o aviso y corte si pci no está (DA11). */
  private async failed(state: RoomState, remote: RemoteCall, turn: Turn, kind: TurnKind): Promise<void> {
    remote.failures += 1;
    const max = Math.max(1, Number(this.config.get<string>('GLOBALVOICE_MAX_TURN_FAILURES', '2')) || 2);
    const down = kind === 'start' || remote.failures >= max;
    const key = down ? 'GLOBALVOICE_GLOBALBOT_DOWN_TEXT' : 'GLOBALVOICE_FALLBACK_TEXT';
    if (down) this.logger.error(`[${state.route.listen}] pci no disponible (${kind === 'start' ? 'falló el start' : `${remote.failures} fallas seguidas`}): aviso y corte`);
    await this.sayFixed(state, turn, this.config.get<string>(key, ''), down);
    if (down) await this.hangupTail(turn);
    if (down && !state.closed) remote.control.hangup('error');
  }

  /**
   * Antes de cortar, `GLOBALVOICE_HANGUP_TAIL_MS` (1500): lo último ya salió del bot pero todavía
   * viaja por LiveKit, el SIP y la central hasta el teléfono (medio segundo a un segundo). Cortar
   * en el acto se comía la despedida entera (2026-12-13). Si la persona corta antes, no se espera.
   */
  private hangupTail(turn: Turn): Promise<void> {
    const ms = Math.max(0, Number(this.config.get<string>('GLOBALVOICE_HANGUP_TAIL_MS', '1500')) || 0);
    const signal = turn.abort.signal;
    if (!ms || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /** Dice un texto fijo del voicebot (relleno, fallback, aviso): no va al historial ni a pci. */
  private async sayFixed(state: RoomState, turn: Turn, text: string, must = true): Promise<void> {
    if (!text || state.closed) return;
    try {
      const pcm = await this.literals.literal(text);
      if (state.closed || turn.abort.signal.aborted) return;
      await this.say(state.route, state, null, ReplyAudio.complete(text, pcm), turn, undefined, { must, record: false });
    } catch (error) {
      this.logger.warn(`[${state.route.listen}] no se pudo decir "${text}": ${(error as Error).message}`);
    }
  }

  /**
   * Avisos durante esperas largas (C65, §5.5; reemplaza el relleno único de C49). Desde que se
   * manda el turno: el primero a GLOBALVOICE_FILLER_AFTER_MS, los siguientes cada
   * GLOBALVOICE_WAIT_INTERVAL_MS desde que terminó de sonar el anterior, hasta GLOBALVOICE_WAIT_MAX. Cubren
   * la espera de pci y la del LLM de voz y el TTS hasta que la respuesta tiene audio. Del motivo del
   * último `progress` de pci; genéricos si no hubo o si pci ya respondió. Cada uno va en un turno
   * propio: si el usuario lo corta, no se retoma y la respuesta se sigue esperando igual.
   *
   * Nunca se pisa con la respuesta: no arranca si la respuesta ya tiene audio (`attach`), y si
   * arrancó, la respuesta espera a que termine (`done`) más FILLER_GAP_MS, para que no suene
   * pegada ("Un momento… ¿Me repetís…?" de corrido se oye como encimado). Si a la hora de un aviso
   * el usuario está hablando, la cuenta vuelve a empezar cuando suelta la palabra.
   */
  private waitNotices(state: RoomState, remote: RemoteCall, sentAt: number): Notices {
    const afterMs = Number(this.config.get<string>('GLOBALVOICE_FILLER_AFTER_MS', '1500'));
    const intervalMs = Math.max(0, Number(this.config.get<string>('GLOBALVOICE_WAIT_INTERVAL_MS', '4500')) || 0);
    const max = Number(this.config.get<string>('GLOBALVOICE_WAIT_MAX', '3'));
    let cancelled = false;
    let response: ReplyAudio | undefined;
    let playing: Promise<void> = Promise.resolve();
    let timer: NodeJS.Timeout | undefined;
    let count = 0;
    let reason: string | undefined;
    let label: string | undefined;

    const arm = (delayMs: number) => {
      clearTimeout(timer);
      timer = setTimeout(fire, Math.max(0, delayMs));
    };
    const fire = () => {
      timer = undefined;
      if (cancelled || state.closed || count >= max || (response && response.total > 0)) return;
      const floor = this.floorWaitMs(state);
      if (floor > 0) {
        arm(floor + (count === 0 ? afterMs : intervalMs));
        return;
      }
      const text = pickWaitText(waitTexts(this.config, reason, label), remote.waitTexts);
      if (!text) return;
      count += 1;
      const noticeTurn: Turn = { abort: new AbortController(), phase: 'speaking' };
      const previous = state.turn;
      state.turn = noticeTurn;
      playing = this.sayNotice(state, noticeTurn, text)
        .finally(() => {
          if (state.turn === noticeTurn) state.turn = previous;
          if (!cancelled && count < max) arm(intervalMs);
        })
        .then(() => new Promise<void>((resolve) => setTimeout(resolve, FILLER_GAP_MS)));
    };
    if (afterMs > 0 && max > 0) arm(sentAt + afterMs - Date.now());

    return {
      progress: (newReason, newLabel) => {
        reason = newReason;
        label = newLabel;
      },
      answered: () => {
        reason = undefined;
        label = undefined;
      },
      cancel: () => {
        cancelled = true;
        clearTimeout(timer);
      },
      attach: (audio) => {
        response = audio;
      },
      get done() {
        return playing;
      },
    };
  }

  /**
   * Dice un aviso de espera (C65): pregrabado; si todavía no lo está (un `{label}` nuevo, la config
   * recién cambiada), en streaming, como un literal sin grabar (C60). No va al historial ni a pci.
   */
  private async sayNotice(state: RoomState, turn: Turn, text: string): Promise<void> {
    if (state.closed) return;
    const signal = turn.abort.signal;
    try {
      let audio: ReplyAudio;
      if (await this.literals.isRecorded(text)) {
        audio = ReplyAudio.complete(text, await this.literals.literal(text));
      } else {
        this.literals.remember(text);
        const streaming = new ReplyAudio(this.tts.streamSampleRate);
        audio = streaming;
        void (async () => {
          for await (const pcm of this.tts.stream(text, signal)) streaming.append(pcm);
          streaming.endSegment(text, 0);
        })().then(
          () => streaming.finish(),
          (error: unknown) => streaming.finish(error as Error),
        );
        await streaming.waitForAudio(signal);
      }
      if (state.closed || signal.aborted || audio.total === 0) return;
      this.logger.log(`[${state.route.listen}] aviso de espera: "${text}"`);
      await this.say(state.route, state, null, audio, turn, undefined, { record: false, notice: true });
    } catch (error) {
      this.logger.warn(`[${state.route.listen}] no se pudo decir el aviso "${text}": ${(error as Error).message}`);
    }
  }

  /**
   * La respuesta de pci, 'timeout' a la hora límite o 'closed' si la llamada terminó antes. El límite
   * se puede correr mientras se espera (`progress`, C65).
   */
  private waitReply(state: RoomState, reply: Promise<VoiceTurnReply>, limit: Deadline): Promise<VoiceTurnReply | 'timeout' | 'closed'> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: VoiceTurnReply | 'timeout' | 'closed') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        limit.moved = undefined;
        state.waiters.delete(onWake);
        resolve(value);
      };
      const onWake = () => {
        if (state.closed) finish('closed');
      };
      const arm = () => setTimeout(() => finish('timeout'), Math.max(0, limit.at - Date.now()));
      let timer = arm();
      limit.moved = () => {
        clearTimeout(timer);
        timer = arm();
      };
      state.waiters.add(onWake);
      void reply.then(finish);
    });
  }

  private get turnTimeoutMs(): number {
    return Number(this.config.get<string>('GLOBALVOICE_TURN_TIMEOUT_MS', '8000'));
  }

  /**
   * Dice `audio` en el room de habla mientras se sigue generando, y lo guarda en el historial
   * (solo lo que se oyó si lo cortaron). `userText` null = el bot habla por iniciativa propia.
   */
  private async say(
    route: VoiceRoute,
    state: RoomState,
    userText: string | null,
    audio: ReplyAudio,
    turn: Turn,
    clock?: TurnClock,
    options: SayOptions = {},
  ): Promise<'done' | 'restart'> {
    const room = route.listen;
    const signal = turn.abort.signal;
    // No pisar al usuario: si empezó a hablar mientras el bot pensaba, esperar a que termine.
    // Si al final dijo algo más, esta respuesta ya quedó vieja: se rehace con todo junto
    // (salvo que haya que decirla igual: committed, start, avisos).
    if (await this.waitForFloor(state, signal)) {
      if (signal.aborted || (state.pending.length > 0 && !options.must)) return 'restart';
    }

    // Recién entrada la llamada, el teléfono todavía puede estar sonando (C62): se espera a que
    // LiveKit la atienda. Ya resuelta, no demora nada.
    const ready = state.remote?.ready;
    if (ready) {
      await new Promise<void>((resolve) => {
        const done = () => {
          signal.removeEventListener('abort', done);
          resolve();
        };
        signal.addEventListener('abort', done);
        void ready.then(done);
      });
      if (signal.aborted) return options.must ? 'done' : 'restart';
    }

    const id = randomUUID();
    const rewind = Math.round((audio.sampleRate * Number(this.config.get<string>('GLOBALVOICE_RESUME_REWIND_MS', '1000'))) / 1000);
    const maxResumes = Number(this.config.get<string>('GLOBALVOICE_MAX_RESUMES', '5'));
    let offset = 0; // desde qué sample se reproduce en este intento
    let heard = 0;
    let resumes = 0;
    let interrupted = false;
    /** Se agotaron las retomas y lo último también era ruido (C58): aviso de ruido al final. */
    let noise = false;

    for (;;) {
      turn.phase = 'speaking';
      turn.cutBy = undefined;
      const playback = new AbortController();
      turn.playback = playback;
      const playSignal = AbortSignal.any([signal, playback.signal]);
      const result: PlayResult = await this.voice.play(route.speak, audio.read(offset, playSignal), {
        sampleRate: audio.sampleRate,
        signal: playSignal,
        onStart: () => {
          clock?.mark('primer sonido');
          if (offset === 0) this.replied({ id, room: route.speak, listenRoom: route.listen, text: audio.text, inReplyTo: userText ?? '' });
        },
      });
      heard = offset + result.playedSamples;
      interrupted = result.interrupted;
      if (!interrupted) break;

      // Lo cortó solo la señal del VAD: puede haber sido ruido. Se espera a que el usuario
      // termine y llegue su transcripción; si no llega nada, el bot retoma donde quedó.
      if (turn.cutBy !== 'signal' || signal.aborted || options.notice) break;
      turn.phase = 'waiting';
      // Llegó texto = habló de verdad: no hace falta esperar a que se calle para decidir.
      await this.waitForFloor(state, signal, () => state.pending.length > 0);
      if (state.pending.length > 0 || signal.aborted) break;
      if (resumes >= maxResumes) {
        noise = true;
        break;
      }

      resumes += 1;
      offset = Math.max(0, Math.floor(heard) - rewind);
      this.logger.log(`[${room}] era ruido: retomo la respuesta desde ${(offset / audio.sampleRate).toFixed(1)} s`);
    }

    if (interrupted) {
      if (!options.notice) this.interrupted(route);
      // No llegó a decir nada audible: es como si siguiera pensando. Con ruido no: rehacerla
      // volvería a cortarse igual.
      if (heard < (audio.sampleRate * MIN_HEARD_MS) / 1000 && !options.must && !noise) return 'restart';
      this.logger.log(`[${room}] cortado a los ${(heard / audio.sampleRate).toFixed(1)} s de la respuesta`);
    }

    // Una línea por respuesta para diagnosticar cortes: cuánto audio se generó y cuánto sonó.
    const secs = (samples: number) => (samples / audio.sampleRate).toFixed(2);
    this.logger.log(
      `[${room}] audio: ${secs(heard)} s reproducidos de ${secs(audio.total)} s generados` +
        `${audio.error ? ` (el TTS falló: ${audio.error.message})` : ''}` +
        `${interrupted ? ' (interrumpido)' : ''}${resumes ? ` (${resumes} retoma${resumes > 1 ? 's' : ''})` : ''}`,
    );

    // El texto completo recién se conoce al final (mismo id).
    this.replied({ id, room: route.speak, listenRoom: route.listen, text: audio.text, inReplyTo: userText ?? '' });
    if (state.remote && options.turnId) {
      state.remote.lastSpoken = { turnId: options.turnId, heardText: interrupted ? audio.heardText(heard) : audio.text, interrupted };
    }
    if (!state.closed && options.record !== false) {
      const maxMessages = Number(this.config.get<string>('GLOBALVOICE_HISTORY_TURNS', '10')) * 2;
      if (userText !== null) state.history.push({ role: 'user', content: userText });
      state.history.push({ role: 'assistant', content: interrupted ? audio.heardText(heard) : audio.text });
      state.history.splice(0, Math.max(0, state.history.length - maxMessages));
    }
    if (noise) await this.sayNoise(state, turn, resumes);
    return 'done';
  }

  /**
   * Ruido en la línea (C58): el VAD calló al bot más veces que GLOBALVOICE_MAX_RESUMES y nunca llegó
   * texto. Dice GLOBALVOICE_NOISE_TEXT entero, sin esperar a que el usuario "suelte la palabra" (es
   * ruido) y sin que nada lo corte; lo que llegue mientras tanto queda para el turno siguiente.
   * No va al historial ni a pci, y la llamada sigue.
   */
  private async sayNoise(state: RoomState, turn: Turn, resumes: number): Promise<void> {
    const route = state.route;
    this.logger.warn(`[${route.listen}] ruido: ${resumes} retomas, aviso de ruido`);
    const text = this.config.get<string>('GLOBALVOICE_NOISE_TEXT', '');
    if (!text || state.closed) return;
    try {
      const pcm = await this.literals.literal(text);
      if (state.closed || turn.abort.signal.aborted) return;
      const audio = ReplyAudio.complete(text, pcm);
      // `waiting`: ni speechSignal ni enqueue cortan un turno en esta fase. Solo el fin de la llamada.
      turn.phase = 'waiting';
      turn.playback = undefined;
      const id = randomUUID();
      await this.voice.play(route.speak, audio.read(0, turn.abort.signal), {
        sampleRate: audio.sampleRate,
        signal: turn.abort.signal,
        onStart: () => this.replied({ id, room: route.speak, listenRoom: route.listen, text, inReplyTo: '' }),
      });
    } catch (error) {
      this.logger.warn(`[${route.listen}] no se pudo decir el aviso de ruido: ${(error as Error).message}`);
    }
  }

  /** Salió una respuesta (al empezar a sonar y al terminar, mismo id). Gancho para los tests. */
  protected replied(_reply: BotReply): void {}

  /** El usuario cortó al bot y se confirmó con texto. Gancho para los tests. */
  protected interrupted(_route: VoiceRoute): void {}

  private state(route: VoiceRoute): RoomState {
    let state = this.rooms.get(route.listen);
    if (!state) {
      state = {
        route,
        pending: [],
        running: null,
        history: [],
        userSpeakingSince: 0,
        transcriptsDue: 0,
        transcriptDueBy: 0,
        waiters: new Set(),
        closed: false,
      };
      this.rooms.set(route.listen, state);
    }
    return state;
  }
}

interface Notices {
  /** pci avisó un paso lento (C65): los avisos que siguen son de ese motivo. */
  progress(reason: string, label?: string): void;
  /** pci respondió: lo que queda es la espera del LLM de voz y el TTS (avisos genéricos). */
  answered(): void;
  cancel(): void;
  /** El audio de la respuesta: si ya tiene algo cuando toca un aviso, no arranca. */
  attach(audio: ReplyAudio): void;
  /** Termina cuando el aviso en curso terminó de sonar (o enseguida si no hay). */
  readonly done: Promise<void>;
}

/** Hora límite de un turno de pci (epoch ms); `moved` reprograma la espera si se corre. */
interface Deadline {
  at: number;
  moved?: () => void;
}
