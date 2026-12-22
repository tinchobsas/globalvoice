/**
 * Cronómetro de un turno del bot: marca cuándo pasa cada etapa, en ms desde que llegó
 * la transcripción del usuario. Se loguea una línea por turno para medir la latencia
 * (ver docs/LATENCIA.md). Cada marca vale la primera vez: "primer sonido" no se pisa.
 */
export class TurnClock {
  private readonly marks = new Map<string, number>();

  constructor(
    /** Cuándo llegó la (primera) transcripción del turno a la API (epoch ms). */
    readonly receivedAt = Date.now(),
    /** Cuándo la generó el STT (timestamp del evento), para ver la demora STT → API. */
    readonly transcribedAt?: number,
  ) {}

  mark(name: string): void {
    if (!this.marks.has(name)) this.marks.set(name, Date.now() - this.receivedAt);
  }

  get(name: string): number | undefined {
    return this.marks.get(name);
  }

  /** "stt→api 12ms · llm 1ª palabra 950 · … " en el orden en que pasaron. */
  summary(): string {
    const parts = [...this.marks].sort((a, b) => a[1] - b[1]).map(([name, ms]) => `${name} ${ms}`);
    if (this.transcribedAt !== undefined && Number.isFinite(this.transcribedAt)) {
      parts.unshift(`stt→api ${this.receivedAt - this.transcribedAt}`);
    }
    return `${parts.join(' · ')} ms`;
  }
}
