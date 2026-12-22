import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { invalidSettings } from './env.validation';

/** Interno tal como lo manda pci (contrato §3.5). Se usa desde H2. */
export interface Extension {
  id: string;
  number: string;
  name: string;
  tenantId: string;
  flowId: string | null;
  enabled: boolean;
}

/** Respuesta de GET {GLOBALBOT_URL}/integrations/globalvoice/config (contrato §3.1), ya validada. */
export interface GlobalbotConfig {
  version: number;
  settings: Record<string, string>;
  extensions: Extension[];
  /** Textos literal fijos de los flujos de voz, para pregrabarlos (C60). Opcional. */
  voiceLiterals?: string[];
}

/** Pseudo-clave que aparece entre las cambiadas cuando cambió la lista de internos. */
export const EXTENSIONS_KEY = '@extensions';
/** Pseudo-clave que aparece entre las cambiadas cuando cambió la lista de literales de los flujos (C60). */
export const VOICE_LITERALS_KEY = '@voiceLiterals';

export interface ConfigChange {
  /** Primera config de pci (o arranque en modo local): todo cuenta como cambiado. */
  first: boolean;
  /** Claves cuyo valor efectivo cambió. */
  keys: ReadonlySet<string>;
  /** Valor efectivo de una clave antes del cambio. */
  previous(key: string): string | undefined;
}

type Watcher = { keys: ReadonlySet<string>; fn: (change: ConfigChange) => unknown; queue: Promise<unknown> };

/** Claves cuyo valor nunca se loguea. */
const SECRET = /SECRET|PASSWORD|API_KEY|TOKEN|RABBITMQ_URL/;
export const isSecretKey = (key: string): boolean => SECRET.test(key);

/**
 * Configuración del voicebot: la del `.env` (con los defaults de env.validation) y, encima,
 * los `settings` que manda pci (contrato §3.1). Reemplaza a ConfigService en todo el código:
 * `get`/`getOrThrow` se usan igual, pero el valor puede cambiar en caliente.
 *
 * - Sin GLOBALBOT_URL (modo local, el de siempre): solo el `.env`, lista desde el arranque.
 * - Con GLOBALBOT_URL: no está lista (`ready`) hasta que llega la primera config válida de pci;
 *   mientras tanto GLOBALVOICE_ENABLED vale false, así nadie atiende llamadas ni consume colas.
 *
 * Un valor vacío cuenta como ausente: vale el del `.env` o el default del que llama.
 * Los componentes que tienen conexiones abiertas se registran con `watch` y se rearman
 * cuando cambia alguna de sus claves (las `reconecta` de §3.4); el resto lee en cada uso.
 */
@Injectable()
export class VoicebotConfig {
  private readonly logger = new Logger(VoicebotConfig.name);
  private remote: Record<string, string> = {};
  private extensionList: Extension[] = [];
  private literalList: string[] = [];
  private currentVersion: number | null = null;
  private isReady: boolean;
  private readonly watchers = new Set<Watcher>();

  constructor(private readonly local: ConfigService) {
    this.isReady = !this.globalbotMode;
  }

  /** La config viene de pci (hay GLOBALBOT_URL en el `.env`). */
  get globalbotMode(): boolean {
    return Boolean(this.localValue('GLOBALBOT_URL'));
  }

  get ready(): boolean {
    return this.isReady;
  }

  /** Versión de la config de pci aplicada; null en modo local o antes de la primera. */
  get version(): number | null {
    return this.currentVersion;
  }

  get extensions(): readonly Extension[] {
    return this.extensionList;
  }

  /** Textos literal de los flujos de voz que manda pci para pregrabar (C60); vacío si no vino. */
  get voiceLiterals(): readonly string[] {
    return this.literalList;
  }

  /**
   * Internos que se atienden (contrato §3.5): los habilitados de pci. En modo local (sin pci) salen
   * de SIP_INBOUND_NUMBERS, para que el dev sin pci siga andando.
   */
  get enabledExtensions(): Extension[] {
    if (this.globalbotMode) return this.extensionList.filter((extension) => extension.enabled);
    return [...new Set((this.get<string>('SIP_INBOUND_NUMBERS') ?? '').split(',').map((number) => number.trim()).filter(Boolean))].map(
      (number) => ({ id: number, number, name: number, tenantId: '', flowId: null, enabled: true }),
    );
  }

  get<T extends string = string>(key: string): T | undefined;
  get<T extends string = string>(key: string, fallback: T): T;
  get(key: string, fallback?: string): string | undefined {
    return this.effective(key) ?? fallback;
  }

  getOrThrow<T extends string = string>(key: string): T {
    const value = this.effective(key);
    if (value === undefined) throw new TypeError(`Falta la configuración ${key}`);
    return value as T;
  }

  /** Solo del `.env`: lo que no viene de pci (GLOBALBOT_URL, GLOBALBOT_SERVICE_TOKEN, GLOBALBOT_RABBITMQ_URL…). */
  localValue(key: string): string | undefined {
    const value = this.local.get<string>(key);
    return value === undefined || value === null || String(value) === '' ? undefined : String(value);
  }

  /**
   * Llama a `fn` ahora si la config está lista, y después cada vez que cambia alguna de `keys`.
   * Las llamadas de un mismo watcher van de a una (un rearme no se pisa con el siguiente).
   * Devuelve la función para desuscribirse.
   */
  watch(keys: readonly string[], fn: (change: ConfigChange) => unknown): () => void {
    const watcher: Watcher = { keys: new Set(keys), fn, queue: Promise.resolve() };
    this.watchers.add(watcher);
    if (this.isReady) this.notify(watcher, { first: true, keys: watcher.keys, previous: (key) => this.get(key) });
    return () => this.watchers.delete(watcher);
  }

  /**
   * Aplica una config de pci. Devuelve false si se ignoró: versión vieja, o inválida (falta
   * algo obligatorio); en ese caso queda la anterior. Al arrancar acepta cualquier versión.
   */
  apply(config: GlobalbotConfig): boolean {
    if (this.isReady && this.currentVersion !== null && config.version <= this.currentVersion) return false;

    const next = clean(config.settings);
    const invalid = invalidSettings((key) => next[key] ?? this.localValue(key));
    if (invalid) {
      this.logger.error(`Config v${config.version} de pci rechazada: ${invalid}. Sigue la anterior`);
      return false;
    }

    const before = (key: string) => this.get(key);
    const previousValues = new Map<string, string | undefined>();
    for (const key of new Set([...Object.keys(this.remote), ...Object.keys(next)])) previousValues.set(key, before(key));
    const previousExtensions = JSON.stringify(this.extensionList);
    const previousLiterals = JSON.stringify(this.literalList);

    const first = !this.isReady;
    this.remote = next;
    this.extensionList = config.extensions;
    this.literalList = config.voiceLiterals ?? [];
    this.currentVersion = config.version;
    this.isReady = true;

    const changed = new Set<string>();
    for (const [key, value] of previousValues) if (this.get(key) !== value) changed.add(key);
    if (JSON.stringify(this.extensionList) !== previousExtensions) changed.add(EXTENSIONS_KEY);
    if (JSON.stringify(this.literalList) !== previousLiterals) changed.add(VOICE_LITERALS_KEY);

    // Solo nombres: nunca valores (pueden ser secrets).
    const names = [...changed].sort();
    this.logger.log(
      `Config v${config.version} de pci aplicada` +
        (first
          ? ` (${Object.keys(config.settings).length} claves, ${this.extensionList.length} internos)`
          : `: ${names.length ? names.join(', ') : 'sin cambios'}`),
    );

    const change: ConfigChange = { first, keys: changed, previous: (key) => (previousValues.has(key) ? previousValues.get(key) : before(key)) };
    for (const watcher of this.watchers) {
      if (first || [...watcher.keys].some((key) => changed.has(key))) this.notify(watcher, change);
    }
    return true;
  }

  private notify(watcher: Watcher, change: ConfigChange): void {
    watcher.queue = watcher.queue
      .then(() => watcher.fn(change))
      .catch((error: unknown) => this.logger.error(`No se pudo aplicar el cambio de config: ${(error as Error).message}`));
  }

  private effective(key: string): string | undefined {
    // Antes de la primera config de pci, nada arranca.
    if (!this.isReady && key === 'GLOBALVOICE_ENABLED') return 'false';
    const remote = this.remote[key];
    return remote !== undefined && remote !== '' ? remote : this.localValue(key);
  }
}

function clean(settings: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(settings)) if (value !== '') out[key] = value;
  return out;
}
