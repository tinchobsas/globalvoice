import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { CallOutcome, CallSessionResult, CallSessionService } from '../calls/call-session.service';
import { PhoneRotationService } from '../calls/phone-rotation.service';
import { CONTRACT_VERSION } from '../config/globalbot-config.sync';
import { VoicebotConfig } from '../config/voicebot-config';
import { SipService } from '../sip/sip.service';
import { IncomingCallsService } from './incoming-calls.service';
import { GlobalbotBrokerService, VOICE_EVENTS_QUEUE } from './globalbot/globalbot-broker.service';

/** `call.outbound` (contrato §6, C63). */
export interface OutboundCommand {
  callId?: string;
  to: string[];
  audioUrl?: string;
  flowId?: string;
  digits?: string[];
  maxRounds?: number;
  rotationKey?: string;
  resetRotation?: boolean;
}

/** Con `flowId` se suman `answered` (atendió y entra al circuito de §5) y `busy` (tope C46). */
export type OutboundOutcome = CallOutcome | 'answered' | 'busy';

/** `call.outbound.result` en `globalvoice.events` (§6). */
export interface OutboundResult {
  callId: string;
  outcome: OutboundOutcome;
  answered: boolean;
  digit: string | null;
  to: string;
  round: number;
  maxRounds: number;
  lastAttempt: boolean;
  /** Por qué no se pudo (audio inválido, trunk sin configurar…). Solo para el log de pci. */
  error?: string;
}

const CALL_ID = /^out-[A-Za-z0-9-]{1,64}$/;

interface Running {
  flow: boolean;
  /** Clave de la rotación, para `resetRotation` en `call.hangup`. */
  rotationKey: string;
}

/**
 * Salientes que dispara pci por `globalvoice.commands` (contrato §6, C63). El room es `out-<uuid>`, que
 * es el `callId`.
 *
 * - Sin `flowId`: el flujo de audio + dígito de siempre, con `CallSessionService` tal cual lo usan
 *   `/calls*` (congelados), sin el webhook de n8n: el resultado va a `globalvoice.events`.
 * - Con `flowId`: reserva un lugar del tope C46 (si no hay, `busy` sin tocar la rotación), elige el
 *   número con la misma rotación, disca y, si atienden, la llamada la toma IncomingCallsService
 *   como una entrante (turnos de §5 con `direction: "outbound"`). `answered` sale al atender; el
 *   cierre va por `call.ended`.
 *
 * pci manda un intento por vez para cada saliente; la rotación (C34) es la misma que la de /calls.
 */
@Injectable()
export class OutboundCallsService {
  private readonly logger = new Logger(OutboundCallsService.name);
  private readonly running = new Map<string, Running>();
  /** Salientes con flujo que pci cortó mientras sonaban: si igual atienden, no se adoptan. */
  private readonly cancelled = new Set<string>();

  constructor(
    private readonly sessions: CallSessionService,
    private readonly rotation: PhoneRotationService,
    private readonly broker: GlobalbotBrokerService,
    private readonly sip: SipService,
    private readonly calls: IncomingCallsService,
    private readonly config: VoicebotConfig,
  ) {}

  /** Arranca la saliente en segundo plano. Devuelve el `callId` enseguida, antes de discar. */
  start(command: OutboundCommand): { callId: string } | { error: string } {
    const to = Array.isArray(command.to) ? command.to.filter((n) => typeof n === 'string' && n.trim() !== '').map((n) => n.trim()) : [];
    if (to.length === 0) return { error: 'invalid_to' };
    const callId = command.callId ?? `out-${randomUUID()}`;
    if (!CALL_ID.test(callId)) return { error: 'invalid_call_id' };
    if (this.running.has(callId) || this.calls.has(callId)) return { error: 'call_in_progress' };

    const rotationKey = command.rotationKey ?? this.rotation.parse(to.join(',')).join(',');
    if (command.flowId) {
      this.running.set(callId, { flow: true, rotationKey });
      void this.runFlow(callId, to, rotationKey, command).finally(() => this.running.delete(callId));
      return { callId };
    }
    this.running.set(callId, { flow: false, rotationKey });
    this.logger.log(`[${callId}] saliente de pci (audio + dígito) a ${to.length} número(s)`);
    void this.sessions
      .run({
        to: to.join(','),
        room: callId,
        audioUrl: command.audioUrl,
        digits: command.digits,
        maxRounds: command.maxRounds,
        rotationKey: command.rotationKey,
        resetRotation: command.resetRotation,
        callbackUrl: '', // el resultado va a globalvoice.events, no al webhook de n8n
      })
      .then(
        (result) => this.publish(fromSession(callId, result)),
        (error: unknown) => {
          const message = (error as Error).message;
          this.logger.error(`[${callId}] no se pudo hacer la saliente: ${message}`);
          this.publish({ callId, outcome: 'no-answer', answered: false, digit: null, to: to.join(','), round: 0, maxRounds: command.maxRounds ?? 0, lastAttempt: false, error: message });
        },
      )
      .finally(() => this.running.delete(callId));
    return { callId };
  }

  /**
   * `call.hangup` (§6). Una saliente con flujo ya atendida termina con `call.ended` `bot_hangup`;
   * una que todavía suena, o una sin flujo, se corta sacando al participante SIP del room. false si
   * el `callId` no es una saliente en curso.
   */
  async hangup(callId: string, resetRotation = false): Promise<boolean> {
    const call = this.running.get(callId);
    const answeredFlow = this.calls.has(callId);
    if (!call && !answeredFlow) return false;
    if (resetRotation && call) this.rotation.reset(call.rotationKey);
    if (answeredFlow) return this.calls.hangup(callId);
    if (call?.flow) {
      this.cancelled.add(callId);
      await this.sessions.hangup(callId);
      return true;
    }
    await this.sessions.hangup(callId, undefined, resetRotation ? { rotationKey: call!.rotationKey } : undefined);
    return true;
  }

  private async runFlow(callId: string, to: string[], rotationKey: string, command: OutboundCommand): Promise<void> {
    const base = { callId, digit: null, to: to.join(','), maxRounds: command.maxRounds ?? 0 };
    // Sin lugar (C46): no se disca ni se avanza la rotación; pci reintenta sin contar ronda.
    if (!this.calls.reserveOutbound(callId)) {
      this.logger.warn(`[${callId}] saliente con flujo sin lugar (tope GLOBALVOICE_MAX_CALLS): busy`);
      this.publish({ ...base, outcome: 'busy', answered: false, round: 0, lastAttempt: false });
      return;
    }
    let adopted = false;
    try {
      if (command.resetRotation) this.rotation.reset(rotationKey);
      const maxRounds = command.maxRounds ?? Number(this.config.get<string>('CALL_MAX_ROUNDS', '3'));
      const target = this.rotation.next(to, { key: rotationKey, maxRounds });
      const pick = { maxRounds: target.maxRounds, round: target.round, lastAttempt: target.lastAttempt };
      if (target.exhausted || target.number === null) {
        this.publish({ ...base, ...pick, outcome: 'exhausted', answered: false, lastAttempt: true });
        return;
      }
      this.logger.log(`[${callId}] saliente con flujo a ${target.number} (ronda ${target.round}/${target.maxRounds})`);
      const dial = await this.sip.dial(target.number, `sip-${callId}`, callId);
      if (!dial.answered || this.cancelled.has(callId)) {
        this.publish({ ...base, ...pick, to: target.number, outcome: 'no-answer', answered: false, ...(dial.reason ? { error: dial.reason } : {}) });
        return;
      }
      adopted = true;
      this.publish({ ...base, ...pick, to: target.number, outcome: 'answered', answered: true });
      await this.calls.adoptOutbound(callId, target.number, dial.identity);
    } catch (error) {
      const message = (error as Error).message;
      this.logger.error(`[${callId}] no se pudo hacer la saliente con flujo: ${message}`);
      if (!adopted) this.publish({ ...base, outcome: 'no-answer', answered: false, round: 0, lastAttempt: false, error: message });
    } finally {
      if (!adopted) this.calls.releaseOutbound(callId);
      this.cancelled.delete(callId);
    }
  }

  private publish(result: OutboundResult): void {
    this.logger.log(`[${result.callId}] call.outbound.result ${result.outcome}${result.digit ? ` (${result.digit})` : ''}`);
    const sent = this.broker.publish(VOICE_EVENTS_QUEUE, {
      pattern: 'call.outbound.result',
      timestamp: new Date().toISOString(),
      data: { v: CONTRACT_VERSION, ...result },
    });
    if (!sent) this.logger.warn(`[${result.callId}] sin conexión a pci: call.outbound.result no se publicó`);
  }
}

function fromSession(callId: string, result: CallSessionResult): OutboundResult {
  return {
    callId,
    outcome: result.outcome,
    answered: result.answered,
    digit: result.digit,
    to: result.to,
    round: result.round,
    maxRounds: result.maxRounds,
    lastAttempt: result.lastAttempt,
    ...(result.reason ? { error: result.reason } : {}),
  };
}
