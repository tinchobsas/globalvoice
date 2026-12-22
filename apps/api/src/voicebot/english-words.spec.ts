import { englishWords } from './english-words';

describe('englishWords', () => {
  it('encuentra las palabras en inglés que metió el LLM en la prueba en vivo (2026-10-24)', () => {
    expect(englishWords('¿Querés contarme desde cuándo te started?')).toEqual(['started']);
    expect(englishWords('¿Tenés hydrated, tomaste agua y desayunaste?')).toEqual(['hydrated']);
    expect(englishWords('Puede ser tired de la pantalla.')).toEqual(['tired']);
    expect(englishWords('Podés cerrar los ojos y relaxing un poco.')).toEqual(['relaxing']);
  });

  it('no marca castellano ni préstamos de uso común', () => {
    for (const text of [
      'Ah, ¿estabas armando un chatbot? ¿Con qué lo estás haciendo?',
      'Perfecto, el mate ayuda a despertarse. Ok, sigamos.',
      'Usted tiene razón: la pared y la red andan bien, tengo sed.',
      'Trabajo en marketing y hago streaming los martes.',
      'Lamento que te sientas así. ¿Has dormido bien? Entonces puede ser una tensión pasajera.',
    ]) {
      expect(englishWords(text)).toEqual([]);
    }
  });
});
