const REQUIRED = ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'] as const;

const DEFAULTS: Record<string, string> = {
  LIVEKIT_ROOM: 'voicebot',
  RABBITMQ_URL: 'amqp://guest:guest@localhost:5672/',
  STT_EXCHANGE: 'stt.transcripts',
  SIP_TRUNK_NAME: 'voicebot-out',
  SIP_TRUNK_TRANSPORT: 'auto',
  SIP_RINGING_TIMEOUT: '30',
  SIP_INBOUND_ENABLED: 'false',
  SIP_INBOUND_NAME: 'voicebot-in',
  SIP_INBOUND_GREET_DELAY_MS: '8000',
  VOICEBOT_ANSWER_MARGIN_MS: '500',
  VOICEBOT_HANGUP_TAIL_MS: '1500',
  CALL_AUDIO_SAMPLE_RATE: '16000',
  CALL_MAX_ROUNDS: '3',
  CALL_DIGITS: '1,2',
  CALL_DIGIT_TIMEOUT_MS: '30000',
  VOICEBOT_ENABLED: 'false',
  VOICEBOT_SOURCE: 'amqp',
  VOICEBOT_QUEUE: 'voicebot.turns',
  VOICEBOT_ROUTING_KEY: 'transcript.#',
  VOICEBOT_QUEUE_TTL_MS: '30000',
  VOICEBOT_PREFETCH: '50',
  VOICEBOT_TURN_DEBOUNCE_MS: '0',
  VOICEBOT_BARGE_IN: 'true',
  VOICEBOT_BARGE_IN_MIN_WORDS: '2',
  VOICEBOT_TRANSCRIPT_WAIT_MS: '3000',
  VOICEBOT_BARGE_IN_SPEECH_MS: '0',
  VOICEBOT_RESUME_REWIND_MS: '1000',
  VOICEBOT_MAX_RESUMES: '5',
  VOICEBOT_NOISE_TEXT: 'Hay mucho ruido en la línea y así no puedo seguir la conversación. ¿Podés ir a un lugar más silencioso?',
  VOICEBOT_SPEECH_HOLD_MAX_MS: '15000',
  VOICEBOT_GREETING_ENABLED: 'true',
  VOICEBOT_MAX_CALLS: '3',
  VOICEBOT_TURN_TIMEOUT_MS: '8000',
  VOICEBOT_FILLER_AFTER_MS: '1500',
  VOICEBOT_FILLER_TEXT: 'Un momento…',
  // C65: avisos durante esperas largas (las listas VOICEBOT_WAIT_TEXTS* vienen de pci).
  VOICEBOT_WAIT_INTERVAL_MS: '4500',
  VOICEBOT_WAIT_MAX: '3',
  VOICEBOT_TURN_TIMEOUT_MAX_MS: '20000',
  VOICEBOT_FALLBACK_TEXT: 'Perdón, no te entendí bien. ¿Me lo repetís?',
  VOICEBOT_PCI_DOWN_TEXT: 'En este momento no podemos atenderte. Por favor, volvé a llamar en unos minutos.',
  VOICEBOT_MAX_TURN_FAILURES: '2',
  // C71: cuánto suena el número externo de una transferencia por puente (local, no pasa por pci).
  VOICEBOT_TRANSFER_RING_MS: '25000',
  VOICEBOT_BUSY_TEXT: 'En este momento todas las líneas están ocupadas. Por favor, volvé a llamar en unos minutos.',
  VOICEBOT_GREETING_DIR: './audio/greetings',
  VOICEBOT_TIMEZONE: 'America/Argentina/Buenos_Aires',
  STT_HTTP_JWT_ISSUER: 'stt-service',
  STT_HTTP_JWT_LEEWAY_S: '10',
  MINIMAX_BASE_URL: 'https://api.minimax.io/v1',
  MINIMAX_LLM_API: 'anthropic',
  MINIMAX_LLM_MODEL: 'MiniMax-M3',
  MINIMAX_LLM_MAX_TOKENS: '150',
  MINIMAX_TTS_MODEL: 'speech-2.8-turbo',
  // C66: Piper como segundo TTS.
  VOICEBOT_TTS_PROVIDER: 'minimax',
  PIPER_VOICE: 'es_AR-daniela-high',
  PIPER_LENGTH_SCALE: '1',
  PIPER_NOISE_SCALE: '0.8',
  PIPER_NOISE_W_SCALE: '1',
  // C74: ElevenLabs como tercer TTS.
  ELEVENLABS_BASE_URL: 'https://api.elevenlabs.io',
  ELEVENLABS_MODEL: 'eleven_flash_v2_5',
  ELEVENLABS_LANGUAGE: 'es',
  VOICEBOT_HISTORY_TURNS: '10',
  VOICEBOT_VOICE_IDLE_MS: '600000',
  PORT: '3002',
};

/** Con el voicebot prendido (STT → LLM → TTS) estas pasan a ser obligatorias. */
const REQUIRED_VOICEBOT = ['MINIMAX_API_KEY'] as const;
/** Según el proveedor de TTS (C66). Con piper, MINIMAX_TTS_VOICE_ID es opcional: es el respaldo. */
const REQUIRED_TTS = {
  minimax: ['MINIMAX_TTS_VOICE_ID'],
  piper: ['PIPER_URL'],
  elevenlabs: ['ELEVENLABS_API_KEY', 'ELEVENLABS_VOICE_ID'],
} as const;
type TtsName = keyof typeof REQUIRED_TTS;
/** Rangos de las escalas de Piper (contrato §3.4, C66). */
const PIPER_RANGES: Record<string, [number, number]> = {
  PIPER_LENGTH_SCALE: [0.5, 2],
  PIPER_NOISE_SCALE: [0, 1.5],
  PIPER_NOISE_W_SCALE: [0, 1.5],
};
/** Rangos de ElevenLabs (C74); vacío = el de la voz. */
const ELEVENLABS_RANGES: Record<string, [number, number]> = {
  ELEVENLABS_STABILITY: [0, 1],
  ELEVENLABS_SIMILARITY: [0, 1],
  ELEVENLABS_SPEED: [0.7, 1.2],
};
/** Y si la entrada es el POST del STT (VOICEBOT_SOURCE=http), también el secreto del JWT. */
const REQUIRED_VOICEBOT_HTTP = ['STT_HTTP_JWT_SECRET'] as const;
/** Con la config en pci (PCI_URL), el `.env` solo necesita cómo llegar a pci (contrato §3.4). */
const REQUIRED_PCI = ['PCI_SERVICE_TOKEN'] as const;

/**
 * Qué está mal en una configuración, o undefined si está bien. La usan el arranque (el `.env`)
 * y VoicebotConfig con cada config que llega de pci. Solo nombra claves, nunca valores.
 */
export function invalidSettings(get: (key: string) => unknown): string | undefined {
  const value = (key: string) => {
    const v = get(key) ?? DEFAULTS[key];
    return v === undefined || v === null ? '' : String(v);
  };
  const voicebot = ['true', '1', 'yes', 'on'].includes(value('VOICEBOT_ENABLED').trim().toLowerCase());

  const source = value('VOICEBOT_SOURCE').trim().toLowerCase();
  if (voicebot && !['amqp', 'http'].includes(source)) return `VOICEBOT_SOURCE=${source}: tiene que ser amqp o http`;

  const tts = value('VOICEBOT_TTS_PROVIDER').trim().toLowerCase();
  if (voicebot && !(tts in REQUIRED_TTS)) return `VOICEBOT_TTS_PROVIDER=${tts}: tiene que ser minimax, piper o elevenlabs`;
  const ranges = tts === 'piper' ? PIPER_RANGES : tts === 'elevenlabs' ? ELEVENLABS_RANGES : {};
  if (voicebot) {
    for (const [key, [min, max]] of Object.entries(ranges)) {
      if (value(key).trim() === '') continue; // vacío = ausente: vale el default
      const n = Number(value(key));
      if (!Number.isFinite(n) || n < min || n > max) return `${key}: tiene que ser un número entre ${min} y ${max}`;
    }
  }

  const missing = [
    ...REQUIRED,
    ...(voicebot ? REQUIRED_VOICEBOT : []),
    ...(voicebot ? REQUIRED_TTS[(tts in REQUIRED_TTS ? tts : 'minimax') as TtsName] : []),
    ...(voicebot && source === 'http' ? REQUIRED_VOICEBOT_HTTP : []),
  ].filter((key) => !value(key));
  return missing.length > 0 ? `faltan ${missing.join(', ')}` : undefined;
}

export function validateEnv(config: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...DEFAULTS, ...config };

  // Con pci, lo demás llega después y se valida al recibirlo (VoicebotConfig.apply).
  if (merged.PCI_URL) {
    const missing = REQUIRED_PCI.filter((key) => !merged[key]);
    if (missing.length > 0) throw new Error(`Faltan variables de entorno: ${missing.join(', ')} (ver .env.example)`);
    return merged;
  }

  const invalid = invalidSettings((key) => merged[key]);
  if (invalid) throw new Error(`Variables de entorno inválidas: ${invalid} (ver .env.example)`);
  return merged;
}
