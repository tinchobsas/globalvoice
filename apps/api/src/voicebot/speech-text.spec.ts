import { speakable } from './speech-text';

describe('speakable (texto para el TTS)', () => {
  it('saca el énfasis de markdown que el LLM mete en la respuesta', () => {
    expect(speakable('Martín, podés restablecerla desde el **Portal de Autogestión de Contraseñas**, una sola vez.')).toBe(
      'Martín, podés restablecerla desde el Portal de Autogestión de Contraseñas, una sola vez.',
    );
    expect(speakable('Es *muy* importante y __urgente__, usá `ipconfig` y ~~no~~ esperes.')).toBe(
      'Es muy importante y urgente, usá ipconfig y no esperes.',
    );
  });

  it('títulos, citas y viñetas al comienzo de la línea, fuera; listas numeradas quedan', () => {
    expect(speakable('## Pasos\n- Reiniciá\n* Probá de nuevo\n• Llamá\n> ojo\n1. Primero')).toBe(
      'Pasos\nReiniciá\nProbá de nuevo\nLlamá\nojo\n1. Primero',
    );
  });

  it('un * o # suelto junto a un número es una tecla: se dice', () => {
    expect(speakable('Marcá *9 o 4# para volver, o * para repetir.')).toBe('Marcá asterisco 9 o 4 numeral para volver, o asterisco para repetir.');
  });

  it('guiones bajos y comillas triples que se cuelan, fuera; un * suelto pegado a una palabra, fuera', () => {
    expect(speakable("no puedo crear el ticket ni_RESETEAR_CLAVE_FINAL_'''. ¿Cuál es la sede?")).toBe(
      'no puedo crear el ticket ni RESETEAR CLAVE FINAL. ¿Cuál es la sede?',
    );
    expect(speakable('nota*')).toBe('nota');
  });

  it('un texto sin marcas no cambia', () => {
    const text = 'Seleccione una opción: 1. Petición, 2. Consulta, 3. Volver.';
    expect(speakable(text)).toBe(text);
  });

  describe('direcciones: se dicen en palabras, sin perder ningún símbolo', () => {
    it('el caso real: dominio al final de la oración', () => {
      expect(speakable('La URL es autogestion.diagnosticomaipu.com.ar.')).toBe(
        'La URL es autogestion punto diagnosticomaipu punto com punto ar.',
      );
    });

    it('URL con esquema, puerto, path y query; el esquema no se dice', () => {
      expect(speakable('Entrá a https://mi_sitio.com:8443/~juan/alta-usuario?a=1&b=2#seccion y seguí.')).toBe(
        'Entrá a mi guion bajo sitio punto com dos puntos 8443 barra virgulilla juan barra alta guion usuario ' +
          'signo de pregunta a igual 1 y b igual 2 numeral seccion y seguí.',
      );
      expect(speakable('Ver https://es.wikipedia.org/wiki/Foo_(bar) hoy')).toBe(
        'Ver es punto wikipedia punto org barra wiki barra Foo guion bajo (bar) hoy',
      );
    });

    it('www, barra final y puntuación de la oración afuera; énfasis fuera', () => {
      expect(speakable('Entrá a www.empresa.com.ar/.')).toBe('Entrá a doble ve doble ve doble ve punto empresa punto com punto ar.');
      expect(speakable('(ver https://x.com/a_b), después.')).toBe('(ver x punto com barra a guion bajo b), después.');
      expect(speakable('Usá **https://x.com/a** ahora.')).toBe('Usá x punto com barra a ahora.');
      expect(speakable('Es *portal.empresa.com* nomás.')).toBe('Es portal punto empresa punto com nomás.');
    });

    it('un número decimal no es una dirección', () => {
      expect(speakable('Subió 1.5 puntos, al 2.0_beta.')).toBe('Subió 1.5 puntos, al 2.0 beta.');
    });

    it('email', () => {
      expect(speakable('Escribí a juan_perez@mi-empresa.com.ar.')).toBe(
        'Escribí a juan guion bajo perez arroba mi guion empresa punto com punto ar.',
      );
    });

    it('enlace markdown: "texto: url"; una sola vez si son lo mismo', () => {
      expect(speakable('Entrá a [el portal](https://portal.example.com/alta) y seguí.')).toBe(
        'Entrá a el portal: portal punto example punto com barra alta y seguí.',
      );
      expect(speakable('Entrá a [portal.example.com](https://portal.example.com/).')).toBe('Entrá a portal punto example punto com.');
    });
  });
});
