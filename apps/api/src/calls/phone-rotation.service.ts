import { BadRequestException, Injectable, Logger } from '@nestjs/common';

export interface RotationPick {
  /** El número que toca discar, o null si ya se agotaron las rondas. */
  number: string | null;
  /** Posición dentro de la lista (base 0), o -1 si no hay a quién discar. */
  index: number;
  /** Cuántos números tiene la lista. */
  total: number;
  /** Ronda en curso, base 1: una ronda es una vuelta completa a la lista. */
  round: number;
  /** Tope de rondas que se aplicó. */
  maxRounds: number;
  /** true cuando ya se completaron las `maxRounds` vueltas: no hay que discar. */
  exhausted: boolean;
  /**
   * true en el último intento de la campaña (último número de la última ronda) y en
   * `exhausted`. Es la señal para que el cliente deje de reintentar.
   */
  lastAttempt: boolean;
}

interface Cursor {
  index: number;
  round: number;
}

/**
 * Round-robin de destinos con tope de rondas.
 *
 * `to` puede ser un número o una lista separada por comas. Cada pasada disca el
 * siguiente y, al pasar el último, empieza otra ronda, hasta completar `maxRounds`.
 *
 * Con un número solo, una ronda es un intento: `maxRounds: 3` son tres intentos.
 *
 * Después del último intento, el request siguiente con la misma lista devuelve
 * `exhausted` sin discar y ahí se libera el cursor: el tope frena un loop ciego del
 * cliente (el workflow de n8n corta con `outcome: 'exhausted'`), y el request posterior
 * ya es una campaña nueva en la ronda 1, sin necesidad de `resetRotation`.
 * `lastAttempt` sigue marcando el último intento para quien prefiera cortar antes.
 *
 * El cursor vive en memoria y se identifica por la lista misma (o por `rotationKey`),
 * así que al reiniciar la API todo vuelve a la ronda 1.
 */
@Injectable()
export class PhoneRotationService {
  private readonly logger = new Logger(PhoneRotationService.name);
  private readonly cursors = new Map<string, Cursor>();

  /** "1158855098, 1122334455" → ["1158855098", "1122334455"] */
  parse(to: string): string[] {
    const numbers = to
      .split(',')
      .map((number) => number.trim())
      .filter(Boolean);

    if (numbers.length === 0) {
      throw new BadRequestException('"to" no tiene ningún número: pasá uno, o varios separados por comas');
    }
    return numbers;
  }

  /** Devuelve el número de esta pasada y deja el cursor listo para la siguiente. */
  next(numbers: string[], options: { key?: string; maxRounds?: number } = {}): RotationPick {
    const key = options.key ?? numbers.join(',');
    const maxRounds = options.maxRounds ?? 3;
    const total = numbers.length;
    const cursor = this.cursors.get(key) ?? { index: 0, round: 1 };

    // Campaña agotada: se llega acá en el request que sigue al último intento (o si
    // bajaron maxRounds con una campaña en curso). Se informa y se libera el cursor.
    if (cursor.round > maxRounds) {
      this.cursors.delete(key);
      this.logger.log(`Round-robin ${key}: agotado tras ${maxRounds} ronda(s), no se disca; cursor liberado`);
      return {
        number: null,
        index: -1,
        total,
        round: cursor.round,
        maxRounds,
        exhausted: true,
        lastAttempt: true,
      };
    }

    const index = cursor.index % total;
    const lastAttempt = index === total - 1 && cursor.round === maxRounds;

    if (lastAttempt) {
      // Fin de campaña: el próximo request con esta lista recibe 'exhausted'.
      this.cursors.set(key, { index: 0, round: maxRounds + 1 });
    } else {
      const nextIndex = (index + 1) % total;
      // La ronda avanza recién cuando el cursor vuelve al principio de la lista.
      this.cursors.set(key, { index: nextIndex, round: nextIndex === 0 ? cursor.round + 1 : cursor.round });
    }

    this.logger.log(
      `Round-robin ${key}: ${numbers[index]} (${index + 1}/${total}, ronda ${cursor.round}/${maxRounds})` +
        (lastAttempt ? ' — último intento' : ''),
    );
    return {
      number: numbers[index],
      index,
      total,
      round: cursor.round,
      maxRounds,
      exhausted: false,
      lastAttempt,
    };
  }

  /** Vuelve una lista al primer número y a la ronda 1. Sin clave, reinicia todas. */
  reset(key?: string): void {
    if (key) this.cursors.delete(key);
    else this.cursors.clear();
  }
}
