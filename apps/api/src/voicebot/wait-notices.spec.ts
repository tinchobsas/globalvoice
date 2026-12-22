import { fakeConfig } from '../config/testing';
import { fixedWaitTexts, lines, pickWaitText, waitTexts, WaitTextsUsed } from './wait-notices';

describe('avisos de espera (C65): textos', () => {
  const config = fakeConfig({
    GLOBALVOICE_FILLER_TEXT: 'Un momento…',
    GLOBALVOICE_WAIT_TEXTS: 'Sigo acá.\n  Dame un segundito.  \n\nYa casi.\r\n',
    GLOBALVOICE_WAIT_TEXTS_SOURCE: 'Estoy consultando {label}.\nBusco la información.',
    GLOBALVOICE_WAIT_TEXTS_TICKET: 'Estoy cargando el pedido.',
    GLOBALVOICE_WAIT_TEXTS_DELAY: 'Esperá {label}.',
  });

  it('lines: un texto por línea, recortado y sin vacías', () => {
    expect(lines('a\n b \n\n c\r\n')).toEqual(['a', 'b', 'c']);
    expect(lines(undefined)).toEqual([]);
  });

  it('por motivo; {label} solo en source y solo con nombre; si no queda ninguno, los genéricos', () => {
    expect(waitTexts(config, 'source', 'el clima')).toEqual(['Estoy consultando el clima.', 'Busco la información.']);
    expect(waitTexts(config, 'source')).toEqual(['Busco la información.']);
    expect(waitTexts(config, 'ticket')).toEqual(['Estoy cargando el pedido.']);
    expect(waitTexts(config, 'delay', 'x')).toEqual(['Sigo acá.', 'Dame un segundito.', 'Ya casi.']); // {label} fuera de source no vale
    expect(waitTexts(config, 'webhook')).toEqual(['Sigo acá.', 'Dame un segundito.', 'Ya casi.']);
    expect(waitTexts(config, 'otro')).toEqual(['Sigo acá.', 'Dame un segundito.', 'Ya casi.']);
    expect(waitTexts(config)).toEqual(['Sigo acá.', 'Dame un segundito.', 'Ya casi.']);
  });

  it('sin genéricos, GLOBALVOICE_FILLER_TEXT; sin nada, ninguno', () => {
    expect(waitTexts(fakeConfig({ GLOBALVOICE_FILLER_TEXT: 'Un momento…' }))).toEqual(['Un momento…']);
    expect(waitTexts(fakeConfig({}))).toEqual([]);
  });

  it('para pregrabar: todos los que no tienen {label}, sin repetidos', () => {
    expect(fixedWaitTexts(config)).toEqual(['Sigo acá.', 'Dame un segundito.', 'Ya casi.', 'Busco la información.', 'Estoy cargando el pedido.']);
  });

  it('no repite un texto en la llamada mientras queden otros; agotados, empieza de nuevo sin repetir el último', () => {
    const memory: WaitTextsUsed = { used: new Set() };
    const candidates = ['a', 'b', 'c'];
    const first = [pickWaitText(candidates, memory), pickWaitText(candidates, memory), pickWaitText(candidates, memory)];
    expect(new Set(first).size).toBe(3);
    const last = first[2];
    for (let i = 0; i < 20; i++) {
      const again: WaitTextsUsed = { used: new Set(candidates), last };
      expect(pickWaitText(candidates, again, () => (i % 10) / 10)).not.toBe(last);
    }
    expect(pickWaitText(['solo'], { used: new Set(['solo']), last: 'solo' })).toBe('solo');
    expect(pickWaitText([], memory)).toBeUndefined();
  });
});
