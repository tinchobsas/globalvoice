import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { CONTRACT_VERSION } from '../../config/globalbot-config.sync';
import { BrokerMessage, GlobalbotBrokerService, VOICE_EVENTS_QUEUE, VOICE_TURN_QUEUE } from './globalbot-broker.service';
import { CallInfo, EndReason, parseProgress, parseReply, Spoken, TurnProgress, VoiceTurnReply, VoiceTurnRequest } from './voice-turn.types';

interface Pending {
  callId: string;
  turnId: string;
  resolve: (reply: VoiceTurnReply) => void;
  onProgress?: (progress: TurnProgress) => void;
}

/** Respuesta que llegó después de que se dejó de esperar (timeout): solo importa si es committed. */
export type LateReplyHandler = (callId: string, reply: VoiceTurnReply) => void;

/** Llegó tarde una respuesta sin error: pci está vivo, solo lento (C69). */
export type AliveHandler = (callId: string) => void;

/**
 * Turnos por RPC contra pci (`globalvoice.turn`, contrato §5.3) y eventos de llamada (`globalvoice.events`, §5.2).
 *
 * - `request` manda el turno y devuelve la respuesta; si se deja de esperar (`abandon`, timeout),
 *   una respuesta que llega después va a `onLate` solo si es `committed` (C31): el resto se descarta.
 * - Antes de la respuesta pueden llegar avisos de progreso (C65, el request lleva `progress: true`):
 *   van a `onProgress` mientras se espera; los de un turno abandonado se ignoran.
 * - Los eventos no bloquean la llamada: sin broker se loguean y se pierden (no se reintentan).
 */
@Injectable()
export class VoiceTurnClient implements OnModuleInit {
  private readonly logger = new Logger(VoiceTurnClient.name);
  private readonly pending = new Map<string, Pending>();
  /** correlationId → callId de los turnos abandonados, por si llega tarde una respuesta committed. */
  private readonly abandoned = new Map<string, string>();
  private late?: LateReplyHandler;
  private alive?: AliveHandler;

  constructor(private readonly broker: GlobalbotBrokerService) {}

  onModuleInit(): void {
    this.broker.onReply((message) => this.onReply(message));
  }

  onLate(handler: LateReplyHandler): void {
    this.late = handler;
  }

  /** Cualquier respuesta tardía sin error (committed o no): pci contesta, aunque tarde (C69). */
  onAlive(handler: AliveHandler): void {
    this.alive = handler;
  }

  newTurnId(): string {
    return randomUUID();
  }

  /**
   * Manda el turno. La promesa se resuelve con la respuesta de pci; si no se pudo publicar,
   * enseguida con un error (`broker_unavailable`), como si pci hubiera respondido con falla.
   * `onProgress`: los avisos de progreso del turno (C65) mientras se espera.
   */
  request(
    request: Omit<VoiceTurnRequest, 'v' | 'progress'>,
    onProgress?: (progress: TurnProgress) => void,
  ): { correlationId: string; reply: Promise<VoiceTurnReply> } {
    const correlationId = `c-${randomUUID()}`;
    const reply = new Promise<VoiceTurnReply>((resolve) => {
      this.pending.set(correlationId, { callId: request.callId, turnId: request.turnId, resolve, onProgress });
    });
    const sent = this.broker.publish(VOICE_TURN_QUEUE, {
      pattern: 'globalvoice.turn',
      correlationId,
      replyTo: this.broker.replyQueue,
      timestamp: new Date().toISOString(),
      data: { v: CONTRACT_VERSION, ...request, progress: true },
    });
    if (!sent) this.settle(correlationId, failure(request.turnId, 'broker_unavailable'));
    return { correlationId, reply };
  }

  /** Se deja de esperar (timeout o fin de la llamada). Una respuesta committed tardía va a onLate. */
  abandon(correlationId: string): void {
    const pending = this.pending.get(correlationId);
    if (!pending) return;
    this.pending.delete(correlationId);
    this.abandoned.set(correlationId, pending.callId);
    // No se guarda para siempre: una respuesta de hace más de 10 min ya no se ejecuta.
    setTimeout(() => this.abandoned.delete(correlationId), 10 * 60_000).unref?.();
  }

  /** Olvida todo lo de una llamada que terminó: nada de lo que llegue después se ejecuta. */
  forget(callId: string): void {
    for (const [id, pending] of this.pending) if (pending.callId === callId) this.pending.delete(id);
    for (const [id, owner] of this.abandoned) if (owner === callId) this.abandoned.delete(id);
  }

  /** `startedAt`: cuándo entró la llamada (no cuándo se manda el evento, que sale con el start). */
  callStarted(callId: string, call: CallInfo, startedAt: Date): void {
    this.event('call.started', { callId, ...call, startedAt: startedAt.toISOString() });
  }

  callEnded(callId: string, reason: EndReason, lastSpoken: Spoken | null): void {
    this.event('call.ended', { callId, reason, endedAt: new Date().toISOString(), lastSpoken });
  }

  private event(pattern: string, data: Record<string, unknown>): void {
    const message: BrokerMessage = { pattern, timestamp: new Date().toISOString(), data: { v: CONTRACT_VERSION, ...data } };
    if (!this.broker.publish(VOICE_EVENTS_QUEUE, message)) {
      this.logger.warn(`[${String(data.callId)}] sin conexión a pci: ${pattern} no se publicó (no se reintenta)`);
    }
  }

  private onReply(message: BrokerMessage): void {
    const correlationId = message.correlationId;
    if (!correlationId) return;
    // Un aviso de progreso no es la respuesta: solo importa mientras se la espera, y del mismo turno.
    const progress = parseProgress(message.data);
    if (progress) {
      const pending = this.pending.get(correlationId);
      if (pending && pending.turnId === progress.turnId) pending.onProgress?.(progress);
      return;
    }
    const reply = parseReply(message.data);
    if (this.pending.has(correlationId)) {
      const turnId = this.pending.get(correlationId)!.turnId;
      this.settle(correlationId, reply ?? failure(turnId, 'invalid_reply'));
      return;
    }
    const callId = this.abandoned.get(correlationId);
    if (callId === undefined) return; // de otra instancia o de una llamada terminada
    this.abandoned.delete(correlationId);
    if (reply && !reply.error) this.alive?.(callId);
    if (reply?.committed) {
      this.logger.warn(`[${callId}] llegó tarde una respuesta committed del turno ${reply.turnId}: se ejecuta igual (C31)`);
      this.late?.(callId, reply);
    } else {
      this.logger.log(`[${callId}] respuesta tardía del turno ${reply?.turnId ?? '?'} descartada`);
    }
  }

  private settle(correlationId: string, reply: VoiceTurnReply): void {
    const pending = this.pending.get(correlationId);
    if (!pending) return;
    this.pending.delete(correlationId);
    pending.resolve(reply);
  }
}

export function failure(turnId: string, error: string): VoiceTurnReply {
  return { v: CONTRACT_VERSION, turnId, actions: [], awaitInput: true, committed: false, error };
}
