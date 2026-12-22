import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  ParticipantKind,
  RemoteParticipant,
  RemoteTrack,
  RemoteTrackPublication,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
} from '@livekit/rtc-node';
import { LiveKitService } from '../livekit/livekit.service';
import { CALL_ROOM_PREFIX, SipService } from '../sip/sip.service';
import { ActiveCall, ActiveCallsService, listenRoomOf, sanitize } from './active-calls.service';
import { BotVoiceService } from './bot-voice.service';
import { CallControl, ConversationService, VoiceRoute } from './conversation.service';
import { GreetingService } from './greeting.service';
import { VoiceTurnClient } from './globalbot/voice-turn.client';
import { CallInfo, EndReason, TransferVia } from './globalbot/voice-turn.types';

/** Cada cuánto se listan los rooms para descubrir llamadas nuevas. */
const POLL_MS = 1000;
/** Nombre con que el worker del stt se registra en LiveKit (contrato §4, C20). */
export const STT_AGENT_NAME = 'stt-voicebot';
/**
 * Despachos del worker del stt antes de rendirse. Un despacho pedido mientras el único worker está
 * en drain se pierde (stt/docs/INTEGRATION.md §8.3): si el stt no entra, se borra y se pide de nuevo.
 */
const STT_DISPATCH_ATTEMPTS = 3;
/** Tope de llamadas simultáneas si GLOBALVOICE_MAX_CALLS no es un entero ≥ 1 (C46). */
const DEFAULT_MAX_CALLS = 3;
/** Un room de una llamada que ya terminó no se vuelve a atender (LiveKit tarda en borrarlo). */
const FINISHED_TTL_MS = 10 * 60_000;
/** Claves `reconecta` (contrato §3.4): al cambiar, se cortan las llamadas y se vuelve a empezar. */
const RESTART_KEYS = ['GLOBALVOICE_ENABLED', 'SIP_INBOUND_ENABLED', 'LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'];
/** Tasa del audio reenviado al room de escucha: la que mejor le viene al VAD/Whisper del STT. */
const RELAY_SAMPLE_RATE = 16000;
/**
 * C59: un room creado más de esto antes de que arrancara el proceso es una llamada que ya estaba
 * abierta (el voicebot se reinició en medio). Margen por la diferencia de reloj con LiveKit.
 */
const STALE_MARGIN_MS = 3000;
/** C71: identity de la pata saliente de una transferencia por puente (`bridge-<callKey>`). */
const BRIDGE_PREFIX = 'bridge-';

/** Adonde va el audio del que llama: un track publicado en el room de escucha. */
export interface RelayOutput {
  capture(frame: AudioFrame): Promise<void>;
  close(): Promise<void>;
}

interface CallState {
  callId: string;
  callKey: string;
  route: VoiceRoute;
  /** Room de la llamada (el de habla): acá solo se escucha al que llama para reenviarlo. */
  room?: Room;
  /** Room de escucha `<callKey>-escucha`: el relay publica al que llama para el stt. */
  relayRoom?: Room;
  relay?: RelayOutput;
  /** Reenvío en curso, por track del que llama. */
  readers: Map<string, ReadableStreamDefaultReader<AudioFrame>>;
  /** Ya se aceptó (interno habilitado y dentro del tope). */
  answered: boolean;
  /** Se le dice el mensaje de ocupado y se corta (C46): ya no cuenta para el tope. */
  busy: boolean;
  ended: boolean;
  /** Se dispara al terminar: corta el mensaje de ocupado si el que llama cuelga antes. */
  abort: AbortController;
  /** Identity del participante SIP del que llama (para transferir). */
  sipIdentity?: string;
  /** Con pci: ya se le mandó `start` y `call.started`, así que al terminar va `call.ended` (§5.2). */
  reported: boolean;
  /** Por qué termina, para `call.ended`. Sin valor = cortó el que llama (`hangup`). */
  endReason?: EndReason;
  /** Ya estaba abierta cuando arrancó el proceso (C59): aviso y corte, no se atiende. */
  stale: boolean;
  /**
   * Saliente con flujo que disparó pci (C63): ya atendieron, así que no hay interno ni tope que
   * mirar. `calledNumber` es el remoto; `sipIdentity`, el participante SIP que se discó.
   */
  outbound?: { calledNumber: string; sipIdentity: string };
  /** C71: identity de la pata que se está discando para una transferencia por puente. */
  bridgeIdentity?: string;
}

/**
 * Atiende las llamadas entrantes (SIP_INBOUND_ENABLED), varias a la vez (contrato §3.5 y §4).
 *
 * La regla `callee` de LiveKit (SipService.ensureInbound) crea un room `int-…` por llamada, donde el
 * que llama entra como participante `kind=SIP`. Este servicio lista los rooms cada POLL_MS y, por
 * cada uno nuevo:
 *
 * 1. Entra y espera al participante SIP. El número llamado sale de su atributo
 *    `sip.trunkPhoneNumber` (nunca del nombre del room). Solo se atienden los internos
 *    habilitados (C45): el trunk ya filtra por número llamado, pero si igual entra otro (carrera
 *    entre un cambio en pci y el trunk), se corta sin atender: sin saludo, sin stt, sin LLM.
 * 2. Arma el room de escucha `<callKey>-escucha`, reenvía ahí el audio del que llama y despacha el
 *    worker del stt con `createDispatch(…, "stt-voicebot")`; si no entra, lo vuelve a pedir
 *    (dispatchStt). El stt nunca entra donde habla el bot.
 * 3. Registra la llamada (ActiveCallsService): recién ahí se atienden sus transcripciones.
 * 4. Saluda cuando LiveKit atendió de verdad (`sip.callStatus=active`) + GLOBALVOICE_ANSWER_MARGIN_MS,
 *    con tope SIP_INBOUND_GREET_DELAY_MS (C62).
 *
 * Capacidad (C46): con GLOBALVOICE_MAX_CALLS llamadas atendidas, la siguiente oye GLOBALVOICE_BUSY_TEXT y
 * se corta, sin relay, stt, LLM ni registro. Lo mismo una llamada a la que el stt no entra tras los
 * reintentos. Las salientes con flujo (C63) también cuentan, desde que se discan. El tope es la
 * capacidad del worker `stt-voicebot`.
 *
 * Al cortar: se corta lo que el bot estuviera diciendo, se olvida la charla, la voz del bot sale
 * del room en el acto y se borran los dos rooms (el de escucha saca al worker del stt).
 *
 * Todo el estado es por llamada: nada global.
 */
@Injectable()
export class IncomingCallsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IncomingCallsService.name);
  private readonly calls = new Map<string, CallState>();
  /** callId → cuándo terminó: para no volver a atender un room que LiveKit todavía lista. */
  private readonly finished = new Map<string, number>();
  /** Cuánto se espera a que el worker del stt entre al room de escucha antes de pedirlo de nuevo. */
  protected sttJoinTimeoutMs = 8000;
  protected sttCheckMs = 500;
  private pollTimer?: NodeJS.Timeout;
  private polling = false;
  private pollFailing = false;
  private unwatch?: () => void;
  /** Cuándo arrancó el proceso: los rooms anteriores son llamadas que ya estaban abiertas (C59). */
  protected readonly bootedAt = Date.now();
  /** Salientes con flujo que se están discando: ya ocupan un lugar del tope C46 (C63). */
  private readonly reserved = new Set<string>();
  /**
   * C71: rooms que quedaron como puente entre el que llama y el número externo. Ya no son llamadas
   * del voicebot (no cuentan para el tope ni se reatienden); solo se mira cuándo corta una punta
   * para borrar el room y que no quede la otra colgada.
   */
  private readonly bridged = new Map<string, Room>();

  constructor(
    private readonly config: VoicebotConfig,
    private readonly livekit: LiveKitService,
    private readonly conversation: ConversationService,
    private readonly greeting: GreetingService,
    private readonly voice: BotVoiceService,
    private readonly active: ActiveCallsService,
    private readonly turns: VoiceTurnClient,
    private readonly sip: SipService,
  ) {}

  onModuleInit(): void {
    this.unwatch = this.config.watch(RESTART_KEYS, () => this.restart());
  }

  async onModuleDestroy(): Promise<void> {
    this.unwatch?.();
    await this.stop();
    // Los puentes siguen sin el voicebot: solo se deja de mirarlos (el room no se borra).
    for (const [name, room] of this.bridged) this.dropBridge(name, room);
  }

  private get enabled(): boolean {
    const on = (key: string, fallback: string) =>
      ['true', '1', 'yes', 'on'].includes(this.config.get<string>(key, fallback).trim().toLowerCase());
    return on('GLOBALVOICE_ENABLED', 'false') && on('SIP_INBOUND_ENABLED', 'false');
  }

  /** (Re)arma con la config actual. Corta las llamadas en curso: son claves `reconecta`. */
  private async restart(): Promise<void> {
    const wasRunning = Boolean(this.pollTimer);
    await this.stop();
    if (!this.enabled) {
      if (wasRunning) this.logger.log('Llamadas entrantes apagadas');
      return;
    }
    this.pollTimer = setInterval(() => void this.poll(), POLL_MS);
    this.pollTimer.unref?.();
    this.logger.log(`Esperando llamadas en los rooms ${CALL_ROOM_PREFIX}* (el stt se despacha como '${STT_AGENT_NAME}')`);
    void this.poll();
  }

  private async stop(): Promise<void> {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    await Promise.all([...this.calls.values()].map((call) => this.end(call, 'el voicebot se reinicia')));
  }

  /** Cuántas llamadas SIP se están atendiendo (para /health). */
  get activeCount(): number {
    return [...this.calls.values()].filter((call) => call.answered && !call.ended).length;
  }

  /** Una pasada del listado: atiende los rooms `int-…` nuevos y cierra los que ya no están. */
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const rooms = (await this.livekit.rooms.listRooms()).filter((room) => isCallRoom(room.name));
      const names = new Set(rooms.map((room) => room.name));
      if (this.pollFailing) this.logger.log('Listado de rooms de LiveKit OK de nuevo');
      this.pollFailing = false;

      const now = Date.now();
      for (const [callId, at] of this.finished) if (now - at > FINISHED_TTL_MS) this.finished.delete(callId);

      for (const [name, room] of this.bridged) {
        if (!names.has(name)) this.dropBridge(name, room);
      }
      for (const room of rooms) {
        if (this.calls.has(room.name) || this.finished.has(room.name) || this.bridged.has(room.name)) continue;
        const createdAt = createdAtMs(room);
        void this.answer(room.name, createdAt > 0 && createdAt < this.bootedAt - STALE_MARGIN_MS);
      }
      for (const call of this.calls.values()) {
        // Las salientes (`out-…`) no salen en este listado: se terminan cuando corta el remoto.
        if (!call.outbound && !names.has(call.callId)) void this.end(call, 'el room ya no existe');
      }
    } catch (error) {
      // Se avisa una vez, no en cada pasada.
      if (!this.pollFailing) this.logger.warn(`No se pudo listar los rooms de LiveKit: ${(error as Error).message}`);
      this.pollFailing = true;
    } finally {
      this.polling = false;
    }
  }

  /**
   * C63: reserva un lugar del tope (GLOBALVOICE_MAX_CALLS) para una saliente con flujo antes de
   * discarla, así una entrante no lo ocupa mientras suena. false si no hay lugar (`busy`).
   */
  reserveOutbound(callId: string): boolean {
    if (this.answeredCount >= this.maxCalls) return false;
    this.reserved.add(callId);
    return true;
  }

  /** La saliente no se atendió (o falló): libera su lugar. */
  releaseOutbound(callId: string): void {
    this.reserved.delete(callId);
  }

  /**
   * C63: una saliente con flujo que ya atendieron entra al mismo circuito que una entrante (relay,
   * stt, turnos de §5 con `direction: "outbound"`). Ocupa el lugar que reservó.
   */
  async adoptOutbound(callId: string, calledNumber: string, sipIdentity: string): Promise<void> {
    this.reserved.delete(callId);
    await this.answer(callId, false, { calledNumber, sipIdentity });
  }

  /** ¿Hay una llamada en curso con ese `callId`? */
  has(callId: string): boolean {
    return this.calls.has(callId);
  }

  /** pci corta una llamada en curso (`call.hangup`, §6): termina con `call.ended` `bot_hangup`. */
  async hangup(callId: string): Promise<boolean> {
    const call = this.calls.get(callId);
    if (!call) return false;
    call.endReason ??= 'bot_hangup';
    await this.end(call, 'pci pidió cortar');
    return true;
  }

  /**
   * Entra al room de una llamada nueva y espera al que llama. `stale`: el room es anterior al
   * arranque del proceso (C59), así que solo se avisa y se corta. `outbound`: saliente ya atendida.
   */
  async answer(callId: string, stale = false, outbound?: CallState['outbound']): Promise<void> {
    const callKey = sanitize(callId);
    const call: CallState = {
      callId,
      callKey,
      route: { listen: listenRoomOf(callKey), speak: callId },
      readers: new Map(),
      answered: false,
      busy: false,
      ended: false,
      abort: new AbortController(),
      reported: false,
      stale,
      outbound,
    };
    this.calls.set(callId, call);

    try {
      const room = this.createRoom();
      call.room = room;
      room.on(RoomEvent.ParticipantConnected, (participant) => void this.onJoined(call, participant));
      room.on(RoomEvent.ParticipantDisconnected, (participant) => this.onLeft(call, participant));
      room.on(RoomEvent.TrackPublished, (publication, participant) => this.subscribe(call, publication, participant));
      room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => this.relay(call, track, publication, participant));
      room.on(RoomEvent.TrackUnsubscribed, (_track, publication) => this.stopReader(call, publication.sid));
      room.on(RoomEvent.DtmfReceived, (_code, digit, participant) => this.onDtmf(call, digit, participant));
      room.on(RoomEvent.Disconnected, () => void this.end(call, 'se cortó la conexión al room'));
      await room.connect(this.livekit.url, await this.livekit.mintBotToken(`voicebot-calls-${callKey}`, callId), {
        autoSubscribe: false,
        dynacast: false,
      });
      if (call.ended) return void room.disconnect().catch(() => undefined);

      // El que llama ya puede estar adentro cuando el bot entra.
      for (const participant of room.remoteParticipants.values()) await this.onJoined(call, participant);
    } catch (error) {
      this.logger.error(`[${callId}] no se pudo atender la llamada: ${(error as Error).message}`);
      await this.end(call, 'falló al atender');
    }
  }

  private async onJoined(call: CallState, participant: RemoteParticipant): Promise<void> {
    if (participant.kind !== ParticipantKind.SIP || call.answered || call.busy || call.ended) return;
    if (call.stale) {
      // C71: un puente armado antes del reinicio no es una llamada colgada: se lo deja seguir.
      const room = call.room;
      if (room && [...room.remoteParticipants.values()].some((p) => p.identity.startsWith(BRIDGE_PREFIX))) {
        return void this.handOffBridge(call, 'puente armado antes del arranque: lo dejo seguir');
      }
      return void this.sayStale(call, participant);
    }
    if (call.outbound) return void this.onOutboundJoined(call, call.outbound, participant);
    // Solo los internos habilitados (C45). El número llamado es el punto de recepción.
    const calledNumber = participant.attributes['sip.trunkPhoneNumber'] ?? '';
    const extension = this.config.enabledExtensions.find((candidate) => candidate.number === calledNumber);
    if (!extension) {
      this.logger.warn(
        `[${call.callId}] llamada a ${calledNumber || '(sin número)'}, que no es un interno habilitado: se corta sin atender (de ${caller(participant)})`,
      );
      await this.end(call, 'no es un interno habilitado');
      return;
    }
    // Sin await entre contar y marcar: dos llamadas que entran juntas no pasan las dos.
    const max = this.maxCalls;
    if (this.answeredCount >= max) {
      await this.sayBusy(call, `llamada al interno ${extension.number} de ${caller(participant)} con ${max} llamada(s) en curso (tope GLOBALVOICE_MAX_CALLS)`, participant);
      return;
    }

    call.answered = true;
    call.sipIdentity = participant.identity;
    const startedAt = new Date(); // call.started lleva cuándo entró la llamada (C48), aunque salga con el start
    const ready = this.whenAnswered(call, participant, startedAt.getTime());
    this.logger.log(`[${call.callId}] llamada al interno ${extension.number} (${extension.name}) de ${caller(participant)}`);
    const active: ActiveCall = { kind: 'sip', key: call.callKey, callId: call.callId, route: call.route, extension, calledNumber };
    if (!(await this.connectCall(call, participant, active))) return;

    if (this.config.globalbotMode) {
      // Con pci el saludo es la respuesta del turno `start` (contrato §5.3), y se pide ya: pci, el
      // LLM y el TTS tardan más que la espera. El primer audio espera a que LiveKit atienda (C62).
      const info: CallInfo = {
        extension: extension.number,
        calledNumber,
        callerNumber: participant.attributes['sip.phoneNumber'] ?? '',
        direction: 'inbound',
      };
      call.reported = true;
      this.conversation.startCall(call.route, call.callId, info, this.control(call), startedAt, ready);
      return;
    }
    if (!this.greeting.enabled) return;
    void ready.then(() => {
      if (!call.ended && !call.busy) this.conversation.greet(call.route, () => this.greeting.current());
    });
  }

  /**
   * Lo común de una llamada atendida (entrante o saliente): room de escucha con el relay, registro
   * en las llamadas activas, despacho del stt y el audio del que llama. false si no se pudo.
   */
  private async connectCall(call: CallState, participant: RemoteParticipant, active: ActiveCall): Promise<boolean> {
    try {
      await this.openRelay(call);
    } catch (error) {
      this.logger.error(`[${call.callId}] no se pudo armar el room de escucha: ${(error as Error).message}`);
      await this.livekit.rooms.removeParticipant(call.callId, participant.identity).catch(() => undefined);
      await this.end(call, 'falló el room de escucha');
      return false;
    }
    if (call.ended) return false;

    this.active.add(active);
    void this.dispatchStt(call);
    // Una llamada nueva arranca de cero.
    this.conversation.end(call.route.listen);
    for (const publication of participant.trackPublications.values()) this.subscribe(call, publication, participant);
    return true;
  }

  /** Saliente con flujo ya atendida (C63): turnos de §5 con `direction: "outbound"` y sin interno. */
  private async onOutboundJoined(call: CallState, outbound: NonNullable<CallState['outbound']>, participant: RemoteParticipant): Promise<void> {
    if (participant.identity !== outbound.sipIdentity) return;
    call.answered = true;
    call.sipIdentity = participant.identity;
    const startedAt = new Date();
    const ready = this.whenAnswered(call, participant, startedAt.getTime());
    this.logger.log(`[${call.callId}] saliente a ${outbound.calledNumber} atendida: entra al flujo de pci`);
    const active: ActiveCall = { kind: 'sip', key: call.callKey, callId: call.callId, route: call.route, calledNumber: outbound.calledNumber };
    if (!(await this.connectCall(call, participant, active))) return;

    const info: CallInfo = {
      extension: null,
      calledNumber: outbound.calledNumber,
      callerNumber: this.config.get<string>('SIP_TRUNK_NUMBER', ''),
      direction: 'outbound',
    };
    call.reported = true;
    this.conversation.startCall(call.route, call.callId, info, this.control(call), startedAt, ready);
  }

  /**
   * C62: el participante SIP entra con `sip.callStatus=ringing`, con el teléfono todavía sonando; lo
   * que se reproduzca antes de que LiveKit atienda (`active`) no se oye. Se resuelve a
   * GLOBALVOICE_ANSWER_MARGIN_MS de `active` (si ya entró atendido, solo el margen) o, si `active` no
   * llega, al tope SIP_INBOUND_GREET_DELAY_MS desde que entró. También si la llamada termina antes.
   */
  private whenAnswered(call: CallState, participant: RemoteParticipant, enteredAt: number): Promise<void> {
    const marginMs = Math.max(0, Number(this.config.get<string>('GLOBALVOICE_ANSWER_MARGIN_MS', '500')) || 0);
    const capMs = Math.max(0, Number(this.config.get<string>('SIP_INBOUND_GREET_DELAY_MS', '8000')) || 0);
    const room = call.room;
    return new Promise<void>((resolve) => {
      let margin: NodeJS.Timeout | undefined;
      let activeAt = 0;
      const finish = () => {
        clearTimeout(cap);
        clearTimeout(margin);
        room?.off(RoomEvent.ParticipantAttributesChanged, onAttributes);
        call.abort.signal.removeEventListener('abort', finish);
        resolve();
      };
      const onActive = () => {
        if (activeAt) return;
        activeAt = Date.now();
        clearTimeout(cap);
        margin = setTimeout(() => {
          const now = Date.now();
          this.logger.log(`[${call.callId}] atendida por LiveKit a los ${activeAt - enteredAt} ms de entrar: primer audio a los ${now - enteredAt} ms (${now - activeAt} ms de active)`);
          finish();
        }, marginMs);
      };
      const onAttributes = (changed: Record<string, string>, who: { identity: string }) => {
        if (who.identity === participant.identity && changed['sip.callStatus'] === 'active') onActive();
      };
      const cap = setTimeout(() => {
        this.logger.warn(`[${call.callId}] sip.callStatus no pasó a active en ${capMs} ms (tope SIP_INBOUND_GREET_DELAY_MS): hablo igual`);
        finish();
      }, capMs);
      call.abort.signal.addEventListener('abort', finish);
      room?.on(RoomEvent.ParticipantAttributesChanged, onAttributes);
      if (participant.attributes['sip.callStatus'] === 'active') onActive();
    });
  }

  /** Lo que pci puede pedir sobre esta llamada: cortar (`hangup`) y transferir (`transfer`). */
  private control(call: CallState): CallControl {
    return {
      hangup: (reason) => {
        call.endReason ??= reason;
        void this.end(call, reason === 'bot_hangup' ? 'pci pidió cortar' : 'pci no disponible');
      },
      transfer: async (extension, via) => {
        if (!call.sipIdentity || call.ended) return false;
        if (via === 'bridge') return this.bridge(call, extension);
        const target = extension.includes(':') ? extension : `tel:${extension}`;
        try {
          call.endReason = 'transfer';
          await this.livekit.sip.transferSipParticipant(call.callId, call.sipIdentity, target);
          this.logger.log(`[${call.callId}] transferida a ${target}`);
          void this.end(call, `transferida a ${target}`);
          return true;
        } catch (error) {
          call.endReason = undefined;
          this.logger.error(`[${call.callId}] no se pudo transferir a ${target}: ${(error as Error).message}`);
          return false;
        }
      },
    };
  }

  /**
   * C71: transferencia por puente. Llama al número externo por el trunk de /calls dentro del room de
   * la llamada (el que llama oye el tono mientras suena). Si atiende (200 OK), salen el bot y el
   * relay, va `call.ended` `transfer` y quedan las dos puntas solas. false si no atiende en
   * GLOBALVOICE_TRANSFER_RING_MS, rechaza o falla: la charla dice el failText y corta.
   */
  private async bridge(call: CallState, extension: string): Promise<boolean> {
    // pci manda dígitos con `+` inicial; un `tel:` se desarma, una URI `sip:` no se puede discar por el trunk.
    const number = extension.startsWith('tel:') ? extension.slice(4) : extension;
    if (!/^\+?[0-9*#]+$/.test(number)) {
      this.logger.error(`[${call.callId}] puente a ${extension}: no es un número para el trunk saliente`);
      return false;
    }
    const ringMs = Math.max(1000, Number(this.config.get<string>('GLOBALVOICE_TRANSFER_RING_MS', '25000')) || 25000);
    const identity = `${BRIDGE_PREFIX}${call.callKey}`;
    call.bridgeIdentity = identity;
    this.logger.log(`[${call.callId}] puente: llamo a ${number} por el trunk saliente (suena hasta ${ringMs} ms)`);
    try {
      await this.sip.bridge(number, call.callId, identity, ringMs);
    } catch (error) {
      call.bridgeIdentity = undefined;
      // Si quedó a medias (timeout del pedido), que no siga sonando.
      await this.livekit.rooms.removeParticipant(call.callId, identity).catch(() => undefined);
      if (!call.ended) this.logger.warn(`[${call.callId}] puente a ${number}: no atendió o falló (${(error as Error).message})`);
      return false;
    }
    if (call.ended) {
      // El que llama cortó mientras sonaba: end() ya borró el room (y con él la pata nueva).
      return false;
    }
    call.endReason = 'transfer';
    this.logger.log(`[${call.callId}] puente a ${number}: atendió, quedan las dos puntas`);
    void this.handOffBridge(call, `transferida por puente a ${number}`);
    return true;
  }

  /**
   * C71: la llamada deja de ser del voicebot (charla, voz, relay, stt fuera; `call.ended` si
   * corresponde) pero el room queda con las dos puntas. Se sigue mirando solo para borrarlo cuando
   * corta una de las dos.
   */
  private async handOffBridge(call: CallState, reason: string): Promise<void> {
    const room = call.room;
    await this.end(call, reason, { keepRoom: true });
    if (!room) return;
    this.bridged.set(call.callId, room);
    // Ya no se reenvía a nadie: fuera las suscripciones al audio.
    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) publication.setSubscribed(false);
    }
    const close = (why: string) => {
      if (this.bridged.get(call.callId) !== room) return;
      this.logger.log(`[${call.callId}] puente terminado: ${why}`);
      this.dropBridge(call.callId, room);
      void this.livekit.rooms.deleteRoom(call.callId).catch(() => undefined);
    };
    room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      if (participant.kind === ParticipantKind.SIP) close(`cortó ${participant.identity}`);
    });
    room.on(RoomEvent.Disconnected, () => this.dropBridge(call.callId, room));
    // Una punta pudo cortar mientras se entregaba la llamada.
    const sips = [...room.remoteParticipants.values()].filter((p) => p.kind === ParticipantKind.SIP);
    if (sips.length < 2) close('una punta ya no estaba');
  }

  private dropBridge(callId: string, room: Room): void {
    if (this.bridged.get(callId) !== room) return;
    this.bridged.delete(callId);
    void room.disconnect().catch(() => undefined);
  }

  /** Tecla del que llama (C57): va a la charla como un turno e interrumpe al bot. */
  private onDtmf(call: CallState, digit: string, participant?: RemoteParticipant): void {
    if (!call.answered || call.busy || call.ended) return;
    if (participant && participant.identity !== call.sipIdentity) return;
    if (!/^[0-9*#]$/.test(digit)) return;
    this.logger.log(`[${call.callId}] tecla ${digit}`);
    this.conversation.dtmf(call.route, digit);
  }

  private onLeft(call: CallState, participant: RemoteParticipant): void {
    if (participant.kind !== ParticipantKind.SIP) return;
    // C71: la pata del puente que rechaza o no atiende sale del room; eso lo resuelve bridge().
    if (participant.identity === call.bridgeIdentity) return;
    this.logger.log(`[${call.callId}] cortó ${caller(participant)}`);
    void this.end(call, 'cortó el que llama');
  }

  /** Room de escucha + track del relay. El worker del stt se despacha aparte (dispatchStt). */
  private async openRelay(call: CallState): Promise<void> {
    const listen = call.route.listen;
    const relayRoom = this.createRoom();
    call.relayRoom = relayRoom;
    await relayRoom.connect(this.livekit.url, await this.livekit.mintBotToken(`voicebot-relay-${call.callKey}`, listen), {
      autoSubscribe: false,
      dynacast: false,
    });
    call.relay = await this.createRelayOutput(relayRoom);
  }

  /**
   * Despacha el worker del stt al room de escucha y verifica que entre (un participante con name
   * "stt-voicebot", identity "agent-<jobId>"). Si en sttJoinTimeoutMs no entró, borra ese despacho y
   * pide otro, hasta STT_DISPATCH_ATTEMPTS. No bloquea la llamada: el saludo sale igual.
   */
  private async dispatchStt(call: CallState): Promise<void> {
    const listen = call.route.listen;
    for (let attempt = 1; attempt <= STT_DISPATCH_ATTEMPTS && !call.ended; attempt++) {
      let dispatchId: string | undefined;
      try {
        dispatchId = (await this.livekit.dispatch.createDispatch(listen, STT_AGENT_NAME)).id;
      } catch (error) {
        this.logger.warn(`[${call.callId}] no se pudo despachar el stt (intento ${attempt}/${STT_DISPATCH_ATTEMPTS}): ${(error as Error).message}`);
        await delay(this.sttJoinTimeoutMs);
        continue;
      }
      if (await this.waitForStt(call)) {
        this.logger.log(`[${call.callId}] stt en '${listen}'${attempt > 1 ? ` (intento ${attempt})` : ''}`);
        return;
      }
      if (call.ended) return;
      this.logger.warn(
        `[${call.callId}] el stt no entró a '${listen}' en ${this.sttJoinTimeoutMs / 1000} s ` +
          `(intento ${attempt}/${STT_DISPATCH_ATTEMPTS}): borro el despacho y lo pido de nuevo`,
      );
      await this.livekit.dispatch.deleteDispatch(dispatchId, listen).catch(() => undefined);
    }
    if (!call.ended) {
      // Una llamada que no escucha no sirve (C46): mejor ocupado que un bot sordo.
      this.logger.error(`[${call.callId}] el stt no entró a '${listen}' tras ${STT_DISPATCH_ATTEMPTS} intentos`);
      await this.sayBusy(call, 'el stt no tomó la llamada');
    }
  }

  /** Llamadas atendidas ahora (para el tope), más las salientes que se están discando (C63). */
  private get answeredCount(): number {
    let count = this.reserved.size;
    for (const call of this.calls.values()) if (call.answered && !call.busy && !call.ended) count++;
    return count;
  }

  private get maxCalls(): number {
    const max = Number(this.config.get<string>('GLOBALVOICE_MAX_CALLS', String(DEFAULT_MAX_CALLS)));
    return Number.isInteger(max) && max >= 1 ? max : DEFAULT_MAX_CALLS;
  }

  /**
   * Dice GLOBALVOICE_BUSY_TEXT (pregrabado) en el room de la llamada y corta (C46). Si la llamada ya
   * estaba atendida, primero deja de atenderla: fuera de las llamadas activas, sin saludo ni charla.
   */
  private async sayBusy(call: CallState, why: string, participant?: RemoteParticipant): Promise<void> {
    if (call.busy || call.ended) return;
    call.busy = true;
    call.endReason ??= 'error';
    this.logger.warn(`[${call.callId}] ${why}: mensaje de ocupado y corte`);
    this.active.remove(call.callKey);
    this.conversation.end(call.route.listen);
    for (const sid of [...call.readers.keys()]) this.stopReader(call, sid);
    try {
      // Recién entrado, el teléfono todavía suena: misma espera que el saludo (C62).
      if (!call.answered && participant) await this.whenAnswered(call, participant, Date.now());
      if (!call.ended) {
        const { audio } = await this.greeting.busy();
        await this.voice.play(call.callId, once(audio.samples), { sampleRate: audio.sampleRate, signal: call.abort.signal });
      }
    } catch (error) {
      if (!call.ended) this.logger.warn(`[${call.callId}] no se pudo decir el mensaje de ocupado: ${(error as Error).message}`);
    }
    await this.end(call, 'ocupado');
  }

  /**
   * C59: la llamada ya estaba abierta cuando arrancó el voicebot (se reinició en medio). pci ya no
   * tiene esa conversación en curso del lado del voicebot: no se reatiende (sin start ni
   * call.started). Se dice GLOBALVOICE_GLOBALBOT_DOWN_TEXT, se corta y va `call.ended` con `error`.
   */
  private async sayStale(call: CallState, participant: RemoteParticipant): Promise<void> {
    if (call.busy || call.ended) return;
    call.busy = true; // fuera del tope y sin charla, como el ocupado
    call.endReason = 'error';
    this.logger.warn(`[${call.callId}] la llamada de ${caller(participant)} ya estaba abierta cuando arrancó el voicebot: aviso y corte (C59)`);
    try {
      const text = this.config.get<string>('GLOBALVOICE_GLOBALBOT_DOWN_TEXT', '');
      if (text) {
        const audio = await this.greeting.literal(text);
        if (!call.ended) await this.voice.play(call.callId, once(audio.samples), { sampleRate: audio.sampleRate, signal: call.abort.signal });
      }
    } catch (error) {
      if (!call.ended) this.logger.warn(`[${call.callId}] no se pudo decir el aviso: ${(error as Error).message}`);
    }
    if (this.config.globalbotMode) this.turns.callEnded(call.callId, 'error', null);
    await this.end(call, 'ya estaba abierta al arrancar el voicebot');
  }

  /** ¿Entró el worker del stt al room de escucha dentro de sttJoinTimeoutMs? */
  private async waitForStt(call: CallState): Promise<boolean> {
    const until = Date.now() + this.sttJoinTimeoutMs;
    while (!call.ended) {
      const participants = await this.livekit.rooms.listParticipants(call.route.listen).catch(() => []);
      if (participants.some((p) => p.name === STT_AGENT_NAME || p.identity.startsWith('agent-'))) return true;
      if (Date.now() >= until) return false;
      await delay(this.sttCheckMs);
    }
    return false;
  }

  /** Corta todo lo de una llamada. Idempotente. */
  async end(call: CallState, reason: string, options: { keepRoom?: boolean } = {}): Promise<void> {
    if (call.ended) return;
    call.ended = true;
    this.calls.delete(call.callId);
    this.finished.set(call.callId, Date.now());
    call.abort.abort();
    this.active.remove(call.callKey);
    if (call.answered || call.busy) this.logger.log(`[${call.callId}] llamada terminada: ${reason}`);

    for (const sid of [...call.readers.keys()]) this.stopReader(call, sid);
    if (call.reported) {
      // Antes de cerrar la charla: lo último que se oyó sale de ahí. Sin broker se loguea y sigue.
      this.turns.callEnded(call.callId, call.endReason ?? 'hangup', this.conversation.lastSpoken(call.route.listen));
      this.turns.forget(call.callId);
    }
    this.conversation.end(call.route.listen);
    await Promise.all([
      this.voice.close(call.callId),
      call.relay?.close().catch(() => undefined),
      options.keepRoom ? undefined : call.room?.disconnect().catch(() => undefined),
      call.relayRoom?.disconnect().catch(() => undefined),
    ]);
    // El de escucha saca al worker del stt; el de la llamada corta a quien quede (salvo un puente, C71).
    await Promise.all(
      (options.keepRoom ? [call.route.listen] : [call.route.listen, call.callId]).map((name) =>
        this.livekit.rooms.deleteRoom(name).catch(() => undefined),
      ),
    );
  }

  /** Para los tests. */
  protected createRoom(): Room {
    return new Room();
  }

  /** Publica el track del relay en el room de escucha. Para los tests. */
  protected async createRelayOutput(relayRoom: Room): Promise<RelayOutput> {
    const source = new AudioSource(RELAY_SAMPLE_RATE, 1);
    const track = LocalAudioTrack.createAudioTrack('llamada', source);
    await relayRoom.localParticipant?.publishTrack(track, new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
    return { capture: (frame) => source.captureFrame(frame), close: () => source.close() };
  }

  /** Audio del que llama, a la tasa del relay. Para los tests. */
  protected readTrack(track: RemoteTrack): ReadableStreamDefaultReader<AudioFrame> {
    return new AudioStream(track, RELAY_SAMPLE_RATE, 1).getReader();
  }

  /**
   * Solo el audio del que llama: el del bot (u otros) no tiene que llegar al stt. Tampoco el de la
   * pata de un puente (C71: su tono o el "hola" del externo).
   */
  private subscribe(call: CallState, publication: RemoteTrackPublication, participant: RemoteParticipant): void {
    if (!call.answered || call.ended || !isCaller(call, participant) || publication.kind !== TrackKind.KIND_AUDIO) return;
    publication.setSubscribed(true);
  }

  private relay(call: CallState, track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant): void {
    const output = call.relay;
    const sid = publication.sid;
    if (!isCaller(call, participant) || track.kind !== TrackKind.KIND_AUDIO || !output || !sid || call.ended) return;
    this.stopReader(call, sid);

    const reader = this.readTrack(track);
    call.readers.set(sid, reader);
    void (async () => {
      try {
        for (let r = await reader.read(); !r.done; r = await reader.read()) await output.capture(r.value);
      } catch (error) {
        if (call.readers.get(sid) === reader) this.logger.warn(`[${call.callId}] se cortó el reenvío del audio: ${(error as Error).message}`);
      } finally {
        if (call.readers.get(sid) === reader) call.readers.delete(sid);
      }
    })();
  }

  private stopReader(call: CallState, sid: string | undefined): void {
    const reader = sid ? call.readers.get(sid) : undefined;
    if (!reader || !sid) return;
    call.readers.delete(sid);
    void reader.cancel().catch(() => undefined);
  }
}

async function* once(samples: Int16Array): AsyncGenerator<Int16Array> {
  yield samples;
}

/** Espera que no mantiene vivo el proceso. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/** Un room de llamada `int-…`, no su room de escucha (que también empieza con `int-`). */
/** Cuándo se creó el room según LiveKit (epoch ms); 0 si no lo informa. */
function createdAtMs(room: { creationTime?: bigint | number; creationTimeMs?: bigint | number }): number {
  const ms = Number(room.creationTimeMs ?? 0);
  return ms > 0 ? ms : Number(room.creationTime ?? 0) * 1000;
}

function isCallRoom(name: string): boolean {
  return name.startsWith(CALL_ROOM_PREFIX) && !name.endsWith(listenRoomOf(''));
}

/** El participante SIP que es la llamada (no la pata de un puente, C71). */
function isCaller(call: { sipIdentity?: string }, participant: RemoteParticipant): boolean {
  if (participant.kind !== ParticipantKind.SIP) return false;
  return call.sipIdentity ? participant.identity === call.sipIdentity : !participant.identity.startsWith(BRIDGE_PREFIX);
}

/** Número del que llama según lo que LiveKit pone en los atributos del participante SIP. */
function caller(participant: RemoteParticipant): string {
  return participant.attributes['sip.phoneNumber'] || 'número desconocido';
}
