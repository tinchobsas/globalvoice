/**
 * Palabras en inglés metidas en una respuesta en castellano (el LLM a veces hace code-switching:
 * "¿desde cuándo te started?"). El TTS lee entonces la oración entera con acento inglés. Hoy solo
 * se loguea, para medir cuánto pasa; no se regenera nada.
 *
 * Es una heurística conservadora: prefiere no ver una palabra antes que marcar castellano o
 * préstamos de uso común (chatbot, mate, ok, marketing).
 */

/** Palabras frecuentes del inglés que no existen en castellano. */
const ENGLISH = new Set(
  (
    'the and you your with that this what when where which who why how but because maybe sorry ' +
    'really actually anyway please thanks thank yes yeah just very much also some any about ' +
    'feel feeling tired hydrated started start relax relaxing check screen stress stressed ' +
    'sleep sleeping headache pain better worse right sure well great good fine nice ' +
    'should would could have had been being they them their there here into from'
  ).split(' '),
);

/** Castellano o préstamos asentados que la regla de terminaciones marcaría. */
const SPANISH = new Set(
  (
    'usted merced césped huésped pared red sed ' +
    'marketing camping parking ranking meeting streaming living smoking shopping casting coaching ' +
    'branding catering hosting footing training running piercing hacking ' +
    'whatsapp show shows shampoo short shorts sushi sheriff thriller'
  ).split(' '),
);

/** Palabras en inglés que aparecen en `text`, en minúscula y sin repetir. */
export function englishWords(text: string): string[] {
  const found = new Set<string>();
  for (const word of text.toLowerCase().match(/[\p{L}']+/gu) ?? []) {
    if (SPANISH.has(word)) continue;
    if (ENGLISH.has(word) || looksEnglish(word)) found.add(word);
  }
  return [...found];
}

function looksEnglish(word: string): boolean {
  if (/[áéíóúñü]/.test(word)) return false;
  if (word.length >= 5 && /(ing|ed|ly)$/.test(word)) return true;
  return /^(th|wh|sh)/.test(word);
}
