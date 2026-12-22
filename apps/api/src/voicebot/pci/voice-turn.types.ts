/** Mensajes del canal de voz voicebot ↔ pci (contrato §5). */

export interface CallInfo {
  /** null en las salientes (§6): no entran por un interno. */
  extension: string | null;
  calledNumber: string;
  callerNumber: string;
  direction: 'inbound' | 'outbound';
}

/** Lo que el usuario efectivamente oyó de una respuesta (§5.3 `previous`, §5.2 `lastSpoken`). */
export interface Spoken {
  turnId: string;
  heardText: string;
  interrupted: boolean;
}

/** `no_input` (C64): venció el `noInputMs` de la respuesta anterior sin entrada del usuario. */
export type TurnKind = 'start' | 'user' | 'continue' | 'no_input';

export interface VoiceTurnRequest {
  v: number;
  callId: string;
  turnId: string;
  kind: TurnKind;
  text?: string;
  call?: CallInfo;
  previous?: Spoken;
  supersedes?: string;
  /** Tecla que apretó el que llama (C57), en un turno `user`. */
  dtmf?: string;
  /** C65: el voicebot acepta avisos de progreso de este turno (pci solo los manda si viene). */
  progress?: boolean;
}

/**
 * Aviso de progreso de pci (C65): entró a un paso lento del turno. Llega por el mismo `replyTo` y
 * `correlationId` que la respuesta, antes de ella.
 */
export interface TurnProgress {
  turnId: string;
  /** `source`, `ticket`, `identify`, `webhook`, `delay` (uno desconocido = aviso genérico). */
  reason: string;
  /** Nombre para voz de la fuente (`source`). */
  label?: string;
  /** Lo que puede tardar ese paso: estira el timeout del turno. */
  expectedMs?: number;
}

/** Un `progress` de pci, o undefined si el mensaje no es uno. */
export function parseProgress(data: unknown): TurnProgress | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const message = data as Record<string, unknown>;
  if (message.kind !== 'progress' || typeof message.turnId !== 'string') return undefined;
  return {
    turnId: message.turnId,
    reason: typeof message.reason === 'string' ? message.reason : '',
    ...(typeof message.label === 'string' && message.label.trim() ? { label: message.label.trim() } : {}),
    ...(typeof message.expectedMs === 'number' && Number.isFinite(message.expectedMs) && message.expectedMs > 0 ? { expectedMs: message.expectedMs } : {}),
  };
}

export type SayMode = 'literal' | 'guided' | 'delegate';

export type TurnAction =
  | { type: 'say'; mode: 'literal'; text: string }
  | { type: 'say'; mode: 'guided'; instruction: string; facts?: Record<string, unknown> }
  /** C73: `temperature`, la del nodo de pci que lo generó (opcional). */
  | { type: 'say'; mode: 'delegate'; systemPrompt?: string; context?: string; temperature?: number }
  | { type: 'hangup' }
  /**
   * C70: `failText` es lo que oye el que llama si la transferencia no se hace (pci lo manda siempre);
   * `announce`, lo que se le dice solo al agente al atender (transferencia atendida). Puede traer
   * datos de la persona: no se pregraba ni se loguea entero.
   */
  | { type: 'transfer'; extension: string; failText?: string; announce?: string; via?: TransferVia };

/** C71: `refer` = interno de la central (REFER ciego); `bridge` = número externo, por puente. */
export type TransferVia = 'refer' | 'bridge';

export interface VoiceTurnReply {
  v: number;
  turnId: string;
  actions: TurnAction[];
  awaitInput: boolean;
  /** C64: sin entrada en este tiempo (desde que terminó de sonar), turno `no_input`. Solo con awaitInput. */
  noInputMs?: number;
  committed: boolean;
  superseded?: boolean;
  error: string | null;
}

export type EndReason = 'hangup' | 'bot_hangup' | 'transfer' | 'error';

/** Valida lo mínimo de una respuesta: lo que no se entiende se trata como error de pci. */
export function parseReply(data: unknown): VoiceTurnReply | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const reply = data as Partial<VoiceTurnReply>;
  if (typeof reply.turnId !== 'string') return undefined;
  const actions = Array.isArray(reply.actions) ? reply.actions.filter(isAction) : [];
  return {
    v: typeof reply.v === 'number' ? reply.v : 1,
    turnId: reply.turnId,
    actions,
    awaitInput: reply.awaitInput !== false,
    ...(typeof reply.noInputMs === 'number' && Number.isFinite(reply.noInputMs) && reply.awaitInput !== false ? { noInputMs: reply.noInputMs } : {}),
    committed: reply.committed === true,
    superseded: reply.superseded === true,
    error: typeof reply.error === 'string' && reply.error ? reply.error : null,
  };
}

function isAction(action: unknown): action is TurnAction {
  if (typeof action !== 'object' || action === null) return false;
  const a = action as Record<string, unknown>;
  if (a.type === 'hangup') return true;
  if (a.type === 'transfer') {
    if (typeof a.extension !== 'string' || a.extension === '') return false;
    // C70: los opcionales que no son texto se descartan, no invalidan la acción.
    if (a.failText !== undefined && typeof a.failText !== 'string') delete a.failText;
    if (a.announce !== undefined && typeof a.announce !== 'string') delete a.announce;
    // C71: sin `via` (o uno desconocido) vale `refer`.
    if (a.via !== 'refer' && a.via !== 'bridge') delete a.via;
    return true;
  }
  if (a.type !== 'say') return false;
  if (a.mode === 'literal') return typeof a.text === 'string';
  if (a.mode === 'guided') return typeof a.instruction === 'string';
  if (a.mode !== 'delegate') return false;
  // C73: una temperatura que no es número se descarta, no invalida la acción.
  if (a.temperature !== undefined && (typeof a.temperature !== 'number' || !Number.isFinite(a.temperature))) delete a.temperature;
  return true;
}
