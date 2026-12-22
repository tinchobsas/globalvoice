/**
 * El texto tal como se lo pasa al TTS: sin las marcas de formato que un LLM (o un texto pensado
 * para WhatsApp) mete y que la voz lee en voz alta ("asterisco asterisco Portal…", ensayo del
 * 2026-12-09). Solo cambia lo que suena: el historial y lo que se loguea como dicho no se tocan.
 *
 * - URLs (`https://…`, `www.…`), dominios sueltos (`portal.empresa.com.ar/x`) y emails: sus
 *   símbolos son parte de la dirección, así que se apartan antes de limpiar y vuelven al final
 *   dichos en palabras (`addressForVoice`: "autogestion punto empresa punto com punto ar"); la voz
 *   leía la dirección cruda como una palabra corrida. El punto, la coma o el paréntesis que
 *   cierran la oración quedan afuera.
 * - Enlaces `[texto](url)` → "texto: url" (una sola vez si texto y url son lo mismo).
 * - Énfasis de markdown (`**x**`, `__x__`, `*x*`, `_x_`, `` `x` ``, `~~x~~`) → x.
 * - Títulos (`#`), citas (`>`) y viñetas (`-`, `*`, `•`) al comienzo de la línea, fuera; las
 *   listas numeradas quedan (su número se dice).
 * - Un `*` o `#` suelto junto a un número o entre espacios es una tecla del teléfono ("marcá *9"):
 *   se dice "asterisco"/"numeral". Cualquier otro `*` se saca.
 * - Guiones bajos que quedan (nombres internos como `RESETEAR_CLAVE`) → espacio; comillas
 *   triples, acentos graves, `|` y `~` sueltos, fuera.
 */
export function speakable(text: string): string {
  const kept: string[] = [];
  const keep = (s: string) => `\uE000${kept.push(s) - 1}\uE001`;
  /** Aparta la dirección y devuelve aparte lo que cierra la oración. */
  const keepAddress = (match: string) => {
    const [address, tail] = splitTrailing(match);
    return address ? keep(address) + tail : match;
  };

  let out = text
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) =>
      sameAddress(label, url) ? keep(url) : `${label}: ${keep(url)}`,
    )
    .replace(/\b(?:https?|ftp):\/\/[^\s<>"]+/gi, keepAddress)
    .replace(/[A-Za-z0-9][\w.%+~-]*@[\w-]+(?:\.[\w-]+)+/g, keepAddress)
    .replace(
      /(?<![A-Za-z0-9@.\/:\uE000-])(?:[A-Za-z0-9][\w-]*\.)+[A-Za-z]{2,}(?![A-Za-z0-9-])(?::\d+)?(?:[\/?#][^\s<>"]*)?/g,
      keepAddress,
    );

  out = out
    .replace(/```[a-z]*\n?/gi, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
    .replace(/(^|[^\w*])\*(?=[^\s*\d])([^*\n]*?[^\s*])\*(?![\w*])/g, '$1$2')
    .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*[-*•][ \t]+/gm, '');
  out = out
    .replace(/(^|[\s(])\*(?=\s|\d|$)/g, '$1asterisco ')
    .replace(/(\d)\*(?=\s|$)/g, '$1 asterisco')
    .replace(/(^|[\s(])#(?=\s|\d|$)/g, '$1numeral ')
    .replace(/(\d)#(?=\s|$)/g, '$1 numeral')
    .replace(/\*/g, '')
    .replace(/'''|"""/g, '')
    .replace(/[`|~]/g, ' ')
    .replace(/_+/g, ' ');
  return out
    .replace(/[ \t]+/g, ' ')
    .replace(/ +([,.;:!?])/g, '$1')
    .replace(/ *\n */g, '\n')
    .trim()
    .replace(/\uE000(\d+)\uE001/g, (_m, i: string) => addressForVoice(kept[Number(i)]));
}

/**
 * Separa del final de una dirección lo que es de la oración o del formato: puntuación, comillas,
 * marcas de énfasis y un `)` que no cierra un `(` de la propia dirección.
 */
function splitTrailing(match: string): [string, string] {
  let end = match.length;
  for (;;) {
    const c = match[end - 1];
    if (!c) break;
    if (/[.,;:!?'"*_~`\]}>]/.test(c)) {
      end--;
      continue;
    }
    if (c === ')') {
      const body = match.slice(0, end);
      if ((body.match(/\(/g) ?? []).length < (body.match(/\)/g) ?? []).length) {
        end--;
        continue;
      }
    }
    break;
  }
  return [match.slice(0, end), match.slice(end)];
}

function sameAddress(label: string, url: string): boolean {
  const bare = (s: string) => s.trim().replace(/^(?:https?:\/\/)?(?:www\.)?/i, '').replace(/\/$/, '').toLowerCase();
  return bare(label) === bare(url);
}

const SYMBOL_WORDS: Record<string, string> = {
  '.': 'punto',
  '/': 'barra',
  '-': 'guion',
  _: 'guion bajo',
  '@': 'arroba',
  ':': 'dos puntos',
  '~': 'virgulilla',
  '?': 'signo de pregunta',
  '=': 'igual',
  '&': 'y',
  '#': 'numeral',
  '%': 'por ciento',
  '+': 'más',
  '*': 'asterisco',
};

/**
 * Una dirección como se dice: sin el esquema (`https://`), `www.` como "doble ve doble ve doble ve
 * punto", sin la barra final y con cada símbolo en palabras. Las palabras quedan como palabras.
 */
export function addressForVoice(address: string): string {
  let rest = address.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^mailto:/i, '');
  let out = '';
  if (/^www\./i.test(rest)) {
    out = 'doble ve doble ve doble ve punto ';
    rest = rest.slice(4);
  }
  rest = rest.replace(/\/+$/, '');
  out += rest.replace(/[./\-_@:~?=&#%+*]/g, (c) => ` ${SYMBOL_WORDS[c]} `);
  return out.replace(/\s+/g, ' ').trim();
}
