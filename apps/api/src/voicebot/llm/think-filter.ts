/**
 * Los modelos M2.x de MiniMax devuelven el razonamiento dentro de `content`, envuelto en
 * <think>…</think>. Eso no se tiene que leer en voz alta. Si la respuesta se cortó por
 * max_tokens a mitad del razonamiento, el tag queda abierto: se descarta hasta el final.
 */
export function stripThinking(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '')
    .trim();
}

/**
 * Lo mismo que stripThinking pero para texto que llega de a pedazos (streaming): un tag
 * puede venir partido entre dos chunks, así que se retiene la cola que podría ser el
 * comienzo de uno hasta ver el siguiente.
 */
export class ThinkFilter {
  private buffer = '';
  private thinking = false;

  /** Devuelve lo que ya se puede leer en voz alta de este pedazo. */
  push(chunk: string): string {
    this.buffer += chunk;
    let out = '';
    for (;;) {
      const tag = this.thinking ? '</think>' : '<think>';
      const at = this.buffer.toLowerCase().indexOf(tag);
      if (at >= 0) {
        if (!this.thinking) out += this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + tag.length);
        this.thinking = !this.thinking;
        continue;
      }
      const keep = partialTagSuffix(this.buffer, tag);
      if (!this.thinking) out += this.buffer.slice(0, this.buffer.length - keep);
      this.buffer = this.buffer.slice(this.buffer.length - keep);
      return out;
    }
  }

  /** Lo retenido al terminar: un "<thi" suelto no era un tag. Un <think> sin cerrar se descarta. */
  flush(): string {
    const out = this.thinking ? '' : this.buffer;
    this.buffer = '';
    return out;
  }
}

/** Cuántos caracteres del final de `text` son el principio de `tag`. */
function partialTagSuffix(text: string, tag: string): number {
  const lower = text.toLowerCase();
  for (let n = Math.min(tag.length - 1, lower.length); n > 0; n -= 1) {
    if (tag.startsWith(lower.slice(-n))) return n;
  }
  return 0;
}
