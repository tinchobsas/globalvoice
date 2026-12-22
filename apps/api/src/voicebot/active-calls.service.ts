import { Injectable } from '@nestjs/common';
import type { Extension } from '../config/voicebot-config';
import type { VoiceRoute } from './conversation.service';

/**
 * `callKey` = `callId` con cada `.`, `*` y `#` reemplazado por `_` (contrato §3.5, C33): esos
 * caracteres rompen las routing keys topic. Se usa solo hacia el stt.
 */
export function sanitize(callId: string): string {
  return callId.replace(/[.*#]/g, '_');
}

/** Room de escucha de una llamada: ahí el voicebot reenvía al que llama y entra el stt (§4). */
export function listenRoomOf(callKey: string): string {
  return `${callKey}-escucha`;
}

export interface ActiveCall {
  /** Llamada SIP, entrante o saliente (`key` es el callKey; se habla en el room de la llamada). */
  kind: 'sip';
  /** Lo que llega en `transcript.<key>` (o en `?room=` del sink HTTP). */
  key: string;
  /** Nombre del room de la llamada, tal cual: es lo que va a pci. */
  callId: string;
  route: VoiceRoute;
  /** El interno habilitado al que llamaron (C45: no se atiende otra cosa). Solo en las SIP. */
  extension?: Extension;
  /** Número llamado (`sip.trunkPhoneNumber` en una entrante; el remoto en una saliente). */
  calledNumber?: string;
}

/**
 * Llamadas activas: lo único que el voicebot atiende. Una transcripción o señal del VAD de un room
 * que no está acá (llamada que ya cortó, room de otro, STT mal configurado) se descarta: así una
 * llamada nunca recibe lo que se dijo en otra.
 */
@Injectable()
export class ActiveCallsService {
  private readonly calls = new Map<string, ActiveCall>();

  add(call: ActiveCall): void {
    this.calls.set(call.key, call);
  }

  remove(key: string): void {
    this.calls.delete(key);
  }

  /** La llamada de esa routing key, o undefined si no es una llamada activa. */
  get(key: string): ActiveCall | undefined {
    return this.calls.get(key);
  }

  route(key: string): VoiceRoute | undefined {
    return this.get(key)?.route;
  }

  /** La llamada cuyo room de escucha es `listen` (los eventos de la conversación vienen por ahí). */
  byListenRoom(listen: string): ActiveCall | undefined {
    for (const call of this.list()) if (call.route.listen === listen) return call;
    return undefined;
  }

  list(): ActiveCall[] {
    return [...this.calls.values()];
  }

  /** Llamadas en curso (para /health y health.check). */
  get sipCount(): number {
    return this.calls.size;
  }
}
