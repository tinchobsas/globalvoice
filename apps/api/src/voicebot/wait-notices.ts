import { VoicebotConfig } from '../config/voicebot-config';

/**
 * Avisos durante esperas largas (C65, contrato §5.5): qué textos se dicen. Pregrabados, sin LLM en
 * vivo. Una lista por motivo (el `reason` del `progress` de pci) y una de genéricos.
 */
export const WAIT_REASONS = ['source', 'ticket', 'identify', 'webhook', 'delay'] as const;

const GENERIC_KEY = 'GLOBALVOICE_WAIT_TEXTS';
const reasonKey = (reason: string) => `${GENERIC_KEY}_${reason.toUpperCase()}`;

/** Las listas de avisos: si cambia alguna, se vuelven a pregrabar. */
export const WAIT_TEXT_KEYS = [GENERIC_KEY, ...WAIT_REASONS.map(reasonKey), 'GLOBALVOICE_FILLER_TEXT'];

const LABEL = '{label}';

/** Una lista de settings: un texto por línea (pci no usa la coma, que aparece en el texto natural). */
export function lines(value: string | undefined): string[] {
  return (value ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Los textos posibles para un aviso. Con `reason`, los de su lista; en la de `source`, `{label}`
 * se reemplaza por el nombre para voz de la fuente, y sin nombre quedan solo los que no lo usan.
 * Si no queda ninguno (o no hay motivo), los genéricos; sin genéricos, GLOBALVOICE_FILLER_TEXT.
 */
export function waitTexts(config: VoicebotConfig, reason?: string, label?: string): string[] {
  if (reason && (WAIT_REASONS as readonly string[]).includes(reason)) {
    const own = lines(config.get<string>(reasonKey(reason), ''));
    const texts = reason === 'source' && label ? own.map((text) => text.split(LABEL).join(label)) : own.filter((text) => !text.includes(LABEL));
    if (texts.length > 0) return texts;
  }
  return genericWaitTexts(config);
}

function genericWaitTexts(config: VoicebotConfig): string[] {
  const generic = lines(config.get<string>(GENERIC_KEY, '')).filter((text) => !text.includes(LABEL));
  if (generic.length > 0) return generic;
  const filler = config.get<string>('GLOBALVOICE_FILLER_TEXT', '').trim();
  return filler ? [filler] : [];
}

/** Todos los avisos que se pueden pregrabar tal cual (los de `{label}` los expande pci en voiceLiterals). */
export function fixedWaitTexts(config: VoicebotConfig): string[] {
  const texts = [...genericWaitTexts(config), ...WAIT_REASONS.flatMap((reason) => lines(config.get<string>(reasonKey(reason), '')))];
  return [...new Set(texts.filter((text) => !text.includes(LABEL)))];
}

/** Lo ya dicho en una llamada: no se repite un texto mientras queden otros sin usar. */
export interface WaitTextsUsed {
  used: Set<string>;
  last?: string;
}

/** Uno al azar entre los no usados; si ya se usaron todos, se empieza de nuevo (sin repetir el último). */
export function pickWaitText(candidates: string[], memory: WaitTextsUsed, random = Math.random): string | undefined {
  if (candidates.length === 0) return undefined;
  let fresh = candidates.filter((text) => !memory.used.has(text));
  if (fresh.length === 0) {
    for (const text of candidates) memory.used.delete(text);
    fresh = candidates.length > 1 ? candidates.filter((text) => text !== memory.last) : candidates;
  }
  const text = fresh[Math.floor(random() * fresh.length)];
  memory.used.add(text);
  memory.last = text;
  return text;
}
