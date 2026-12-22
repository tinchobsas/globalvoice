import { PhoneRotationService } from './phone-rotation.service';

describe('PhoneRotationService', () => {
  let rotation: PhoneRotationService;

  beforeEach(() => {
    rotation = new PhoneRotationService();
  });

  it('parsea una lista separada por comas, con o sin espacios', () => {
    expect(rotation.parse(' 1158855098 , 1122334455,1133445566 ')).toEqual([
      '1158855098',
      '1122334455',
      '1133445566',
    ]);
  });

  it('un número solo sigue siendo una lista de uno', () => {
    expect(rotation.parse('1158855098')).toEqual(['1158855098']);
  });

  it('rechaza una lista vacía', () => {
    expect(() => rotation.parse(' , , ')).toThrow(/ningún número/);
  });

  it('cicla en el orden dado y vuelve al primero', () => {
    const numbers = ['111', '222', '333'];
    const discados = [0, 1, 2, 3, 4].map(() => rotation.next(numbers, { maxRounds: 10 }).number);

    expect(discados).toEqual(['111', '222', '333', '111', '222']);
  });

  it('informa posición y total en cada pasada', () => {
    const numbers = ['111', '222'];

    expect(rotation.next(numbers)).toMatchObject({ number: '111', index: 0, total: 2, round: 1 });
    expect(rotation.next(numbers)).toMatchObject({ number: '222', index: 1, total: 2, round: 1 });
  });

  it('con un solo número siempre devuelve el mismo', () => {
    const numbers = ['111'];

    expect(rotation.next(numbers)).toMatchObject({ number: '111', index: 0, total: 1, round: 1 });
    expect(rotation.next(numbers)).toMatchObject({ number: '111', index: 0, total: 1, round: 2 });
  });

  it('cada lista lleva su propio cursor', () => {
    rotation.next(['111', '222']); // avanza solo la primera lista

    expect(rotation.next(['333', '444']).number).toBe('333');
    expect(rotation.next(['111', '222']).number).toBe('222');
  });

  it('rotationKey permite compartir cursor entre listas distintas', () => {
    rotation.next(['111', '222'], { key: 'campaña-1' });

    expect(rotation.next(['333', '444'], { key: 'campaña-1' }).number).toBe('444');
  });

  it('marca el último intento, después informa exhausted y la campaña siguiente arranca de cero', () => {
    const numbers = ['111', '222'];
    const opts = { maxRounds: 3 };
    // 3 rondas × 2 números = 6 intentos.
    const campania = Array.from({ length: 6 }, () => rotation.next(numbers, opts));
    expect(campania.map((p) => p.number)).toEqual(['111', '222', '111', '222', '111', '222']);
    expect(campania.map((p) => p.lastAttempt)).toEqual([false, false, false, false, false, true]);
    expect(campania[5]).toMatchObject({ round: 3, index: 1, exhausted: false });

    // El request que sigue al último intento sale agotado: es lo que corta el loop del cliente.
    expect(rotation.next(numbers, opts)).toMatchObject({
      number: null,
      exhausted: true,
      lastAttempt: true,
    });

    // Y el siguiente ya es una campaña nueva, sin necesidad de resetRotation.
    expect(rotation.next(numbers, opts)).toMatchObject({
      number: '111',
      round: 1,
      exhausted: false,
      lastAttempt: false,
    });
  });

  it('con un número solo, maxRounds son intentos, después exhausted y reinicia', () => {
    const opts = { maxRounds: 3 };
    const intentos = Array.from({ length: 5 }, () => rotation.next(['111'], opts));

    expect(intentos.map((i) => i.number)).toEqual(['111', '111', '111', null, '111']);
    expect(intentos.map((i) => i.exhausted)).toEqual([false, false, false, true, false]);
    expect(intentos[4].round).toBe(1);
    expect(intentos.map((i) => i.lastAttempt)).toEqual([false, false, true, true, false]);
  });

  it('si bajan maxRounds con una campaña en curso, informa exhausted y libera el cursor', () => {
    const numbers = ['111'];
    rotation.next(numbers, { maxRounds: 5 });
    rotation.next(numbers, { maxRounds: 5 }); // quedó en ronda 3

    expect(rotation.next(numbers, { maxRounds: 2 })).toMatchObject({
      exhausted: true,
      lastAttempt: true,
      number: null,
    });
    expect(rotation.next(numbers, { maxRounds: 2 })).toMatchObject({ number: '111', round: 1 });
  });

  it('reset vuelve la lista al principio', () => {
    const numbers = ['111', '222'];
    rotation.next(numbers);
    rotation.reset(numbers.join(','));

    expect(rotation.next(numbers).number).toBe('111');
  });
});
