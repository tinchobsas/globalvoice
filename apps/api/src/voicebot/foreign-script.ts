/**
 * Letras que no son del alfabeto latino (chino, cirílico, etc.) y puntuación CJK o de ancho
 * completo. El M3 a veces degenera a mitad de una respuesta y sigue en chino ("¡Hola! Qué bueno
 * que te。生活", 2026-10-24): lo que viene desde ahí no se manda al TTS.
 */
const FOREIGN = /(?!\p{Script=Latin})\p{L}|[　-〿＀-￯]/u;

/** Posición del primer carácter fuera del castellano, o -1. */
export function foreignScriptIndex(text: string): number {
  return text.search(FOREIGN);
}

/**
 * Deja pasar el texto del LLM hasta el primer carácter fuera del castellano. Ahí corta: entrega lo
 * de antes, deja de leer `deltas` y llama a `onCut` con todo lo recibido hasta ese fragmento.
 */
export async function* untilForeignScript(deltas: AsyncIterable<string>, onCut: (received: string) => void): AsyncGenerator<string> {
  let received = '';
  for await (const delta of deltas) {
    received += delta;
    const at = foreignScriptIndex(delta);
    if (at < 0) {
      yield delta;
      continue;
    }
    if (at > 0) yield delta.slice(0, at);
    onCut(received);
    return;
  }
}
