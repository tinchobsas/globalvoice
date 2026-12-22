import { foreignScriptIndex, untilForeignScript } from './foreign-script';

async function collect(source: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const item of source) out.push(item);
  return out;
}

async function* from(parts: string[]) {
  for (const part of parts) yield part;
}

describe('foreignScriptIndex', () => {
  it('marca chino, puntuación CJK y cirílico', () => {
    expect(foreignScriptIndex('¡Hola! Qué bueno que te。生活')).toBe(23);
    expect(foreignScriptIndex('生活')).toBe(0);
    expect(foreignScriptIndex('Hola Привет')).toBe(5);
    expect(foreignScriptIndex('Hola，¿qué tal?')).toBe(4); // coma de ancho completo
  });

  it('no marca castellano, números ni símbolos comunes', () => {
    expect(foreignScriptIndex('¿Cuánto es? Son $3.500, ñandú, pingüino… «sí» — 50 % – ok')).toBe(-1);
  });
});

describe('untilForeignScript', () => {
  it('entrega hasta el primer carácter no latino, deja de leer y avisa con lo recibido', async () => {
    const read: string[] = [];
    async function* llm() {
      for (const part of ['¡Hola! Qué ', 'bueno que te。生活', ' y más']) {
        read.push(part);
        yield part;
      }
    }
    const onCut = jest.fn();
    expect(await collect(untilForeignScript(llm(), onCut))).toEqual(['¡Hola! Qué ', 'bueno que te']);
    expect(onCut).toHaveBeenCalledWith('¡Hola! Qué bueno que te。生活');
    expect(read).toHaveLength(2); // el resto del LLM no se leyó
  });

  it('sin caracteres raros no toca nada ni avisa', async () => {
    const onCut = jest.fn();
    expect(await collect(untilForeignScript(from(['Todo ', 'bien.']), onCut))).toEqual(['Todo ', 'bien.']);
    expect(onCut).not.toHaveBeenCalled();
  });
});
