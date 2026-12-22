/** Schema emitido por el stt-service — ver ../stt/docs/INTEGRATION.md sección 2. */
export interface TranscriptEvent {
  type?: 'transcript';
  text: string;
  start: number;
  end: number;
  language: string | null;
  timestamp: string;
}

export function isTranscriptEvent(value: unknown): value is TranscriptEvent {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.text === 'string' &&
    typeof v.start === 'number' &&
    typeof v.end === 'number' &&
    (typeof v.language === 'string' || v.language === null) &&
    typeof v.timestamp === 'string' &&
    // Desde que el STT manda señales de voz, las transcripciones traen type: 'transcript'.
    (v.type === undefined || v.type === 'transcript')
  );
}

/**
 * Transición de voz que el VAD del STT detecta antes de transcribir (sin texto):
 * - speech_started: hubo voz sostenida STT_SPEECH_CONFIRM_MS (300 ms; filtra toses y golpes).
 * - speech_ended: el usuario se calló; la transcripción de lo que dijo viene en camino.
 * Salen por la misma routing key que las transcripciones.
 */
export interface SpeechSignalEvent {
  type: 'speech_started' | 'speech_ended';
  timestamp: string;
}

export function isSpeechSignalEvent(value: unknown): value is SpeechSignalEvent {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (v.type === 'speech_started' || v.type === 'speech_ended') && typeof v.timestamp === 'string';
}
