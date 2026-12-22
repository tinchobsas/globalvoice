import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { VOICE_LITERALS_KEY, VoicebotConfig } from '../config/voicebot-config';
import { PcmAudio } from '../calls/wav';
import { TTS_VOICE_KEYS, TtsService, ttsFileExtension, ttsProvider, ttsVoiceKey } from './tts.service';
import { RoomSpeakerService } from './room-speaker.service';
import { PiperSupervisor } from './piper-supervisor.service';
import { fixedWaitTexts, WAIT_TEXT_KEYS } from './wait-notices';
import { speakable } from './speech-text';

export type DayPeriod = 'morning' | 'afternoon' | 'night';

const SALUTATIONS: Record<DayPeriod, string> = {
  morning: 'Buenos días',
  afternoon: 'Buenas tardes',
  night: 'Buenas noches',
};

const DEFAULT_TEMPLATE = '{saludo}, soy tu asistente personal. ¿En qué puedo ayudarte hoy?';
const DEFAULT_BUSY_TEXT = 'En este momento todas las líneas están ocupadas. Por favor, volvé a llamar en unos minutos.';

/** Si cambia alguna, se vuelven a precargar los saludos. */
const PRELOAD_KEYS = [
  'GLOBALVOICE_ENABLED',
  'GLOBALVOICE_GREETING_ENABLED',
  'GLOBALVOICE_GREETING',
  'GLOBALVOICE_BUSY_TEXT',
  'GLOBALVOICE_FILLER_TEXT',
  'GLOBALVOICE_FALLBACK_TEXT',
  'GLOBALVOICE_GLOBALBOT_DOWN_TEXT',
  'GLOBALVOICE_NOISE_TEXT',
  ...TTS_VOICE_KEYS,
  'CALL_AUDIO_SAMPLE_RATE',
];

/** Si cambia alguna, se vuelven a pregrabar los literales de los flujos (C60) y los avisos de espera (C65). */
const LITERAL_KEYS = [VOICE_LITERALS_KEY, ...WAIT_TEXT_KEYS, 'GLOBALVOICE_ENABLED', ...TTS_VOICE_KEYS, 'CALL_AUDIO_SAMPLE_RATE'];

/** Textos fijos del canal de voz con pci (§5.5): se pregraban al arrancar y cuando cambian. */
const PCI_TEXT_KEYS = ['GLOBALVOICE_FILLER_TEXT', 'GLOBALVOICE_FALLBACK_TEXT', 'GLOBALVOICE_GLOBALBOT_DOWN_TEXT', 'GLOBALVOICE_NOISE_TEXT'];

export interface Greeting {
  text: string;
  audio: PcmAudio;
}

/**
 * Saludo inicial del bot, pregrabado: cada variante (mañana/tarde/noche) se genera una
 * sola vez con el TTS y queda en GLOBALVOICE_GREETING_DIR como MP3. El nombre del archivo es
 * un hash del texto y la voz, así que cambiar GLOBALVOICE_GREETING o la voz regenera solo.
 * Al arrancar se precargan las tres en memoria para que el saludo salga sin demora, y de
 * nuevo si cambia (desde pci) el texto o la voz.
 * El mensaje de ocupado (GLOBALVOICE_BUSY_TEXT, C46) se pregraba igual, aunque el saludo esté apagado.
 */
@Injectable()
export class GreetingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GreetingService.name);
  /** Por voz + texto: con la voz cambiada en caliente, el audio viejo no sirve. */
  private readonly cache = new Map<string, Promise<PcmAudio>>();
  /** Claves de `cache` cuyo audio ya está listo (no solo pedido). */
  private readonly ready = new Set<string>();
  private unwatch?: () => void;
  private unwatchLiterals?: () => void;
  private unwatchPiper?: () => void;
  /** Cada pasada de pregrabado de literales cancela la anterior (llegó otra config). */
  private literalsRun = 0;

  constructor(
    private readonly config: VoicebotConfig,
    private readonly tts: TtsService,
    private readonly speaker: RoomSpeakerService,
    private readonly piper: PiperSupervisor,
  ) {}

  onModuleInit(): void {
    this.unwatch = this.config.watch(PRELOAD_KEYS, () => this.preload());
    this.unwatchLiterals = this.config.watch(LITERAL_KEYS, () => void this.preloadLiterals());
    // C68: con Piper, lo que no se pudo pregrabar mientras arrancaba se graba cuando responde.
    this.unwatchPiper = this.piper.onReady(() => {
      this.preload();
      void this.preloadLiterals();
    });
  }

  onModuleDestroy(): void {
    this.unwatch?.();
    this.unwatchLiterals?.();
    this.unwatchPiper?.();
    this.literalsRun++;
  }

  /**
   * C60: pregraba los `voiceLiterals` de pci que falten, de a uno (el TTS de MiniMax tiene un
   * límite compartido con las llamadas en curso: nada de ráfagas). En segundo plano: no bloquea
   * la config. Si llega otra config a mitad de camino, esta pasada se abandona.
   * Con pci, también los avisos de espera (C65): tienen que salir sin demora.
   */
  async preloadLiterals(): Promise<void> {
    const run = ++this.literalsRun;
    if (!isOn(this.config.get<string>('GLOBALVOICE_ENABLED', 'false'))) return;
    if (this.waitingForPiper()) return;
    const texts = [...new Set([...this.config.voiceLiterals, ...(this.config.globalbotMode ? fixedWaitTexts(this.config) : [])])];
    if (texts.length === 0) return;
    let recorded = 0;
    let failed = 0;
    for (const text of texts) {
      if (run !== this.literalsRun || this.waitingForPiper()) return;
      const had = await this.isRecorded(text);
      try {
        await this.audio(text);
        if (!had) recorded++;
      } catch (error) {
        failed++;
        this.logger.warn(`No se pudo pregrabar un literal de los flujos: ${(error as Error).message}`);
      }
    }
    this.logger.log(
      `Literales de los flujos: ${texts.length} (${recorded} grabados ahora, ${texts.length - recorded - failed} ya estaban${failed ? `, ${failed} fallaron` : ''})`,
    );
  }

  /**
   * ¿El audio de este texto, con la voz actual, ya está grabado (en memoria o en el disco)? Si no,
   * `literal` lo tiene que pedir entero al TTS (~2-3 s): mejor decirlo en streaming (C60).
   */
  async isRecorded(text: string): Promise<boolean> {
    if (this.ready.has(this.key(text))) return true;
    try {
      await access(this.file(text, this.voice()));
      return true;
    } catch {
      return false;
    }
  }

  private preload(): void {
    if (!isOn(this.config.get<string>('GLOBALVOICE_ENABLED', 'false'))) return;
    if (this.waitingForPiper()) return;
    const periods = this.enabled ? (Object.keys(SALUTATIONS) as DayPeriod[]) : [];
    // Con pci, también los textos fijos del canal de voz (§5.5): tienen que salir sin demora.
    const fixed = this.config.globalbotMode ? PCI_TEXT_KEYS.map((key) => this.config.get<string>(key, '')).filter(Boolean) : [];
    void Promise.all([...periods.map((period) => this.audio(this.text(period))), this.audio(this.busyText), ...fixed.map((text) => this.audio(text))])
      .then(() => this.logger.log(periods.length ? 'Saludos y mensaje de ocupado precargados' : 'Mensaje de ocupado precargado'))
      .catch((error: unknown) => this.logger.warn(`No se pudieron precargar los saludos: ${(error as Error).message}`));
  }

  /**
   * C68: con Piper todavía arrancando (o caído) no se pregraba nada: fallaría (los pregrabados no
   * tienen respaldo de MiniMax). Se hace cuando Piper responde (`onReady`).
   */
  private waitingForPiper(): boolean {
    return ttsProvider(this.config) === 'piper' && !this.piper.ready;
  }

  get enabled(): boolean {
    return isOn(this.config.get<string>('GLOBALVOICE_ENABLED', 'false')) && isOn(this.config.get<string>('GLOBALVOICE_GREETING_ENABLED', 'true'));
  }

  /**
   * Un literal que salió en streaming porque no estaba grabado (C60): se graba para el caché solo si
   * es uno de los textos fijos de los flujos (`voiceLiterals` de pci). Un literal armado con lo que
   * dijo el usuario no se guarda en disco (datos personales) ni gasta otro pedido al TTS. Sin pci
   * (modo local) no hay lista: no se graba nada nuevo. Los avisos de espera (C65) también se graban.
   */
  remember(text: string): void {
    if (!this.config.voiceLiterals.includes(text) && !(this.config.globalbotMode && fixedWaitTexts(this.config).includes(text))) return;
    if (this.waitingForPiper()) return;
    void this.audio(text).catch((error: unknown) => this.logger.warn(`No se pudo grabar un literal de los flujos: ${(error as Error).message}`));
  }

  /**
   * Un texto fijo, pregrabado con la voz actual (hash de texto + voz): los `say` literal de pci,
   * el relleno, el fallback y el aviso de pci caído (contrato §5.4 y §5.5).
   */
  literal(text: string): Promise<PcmAudio> {
    return this.audio(text);
  }

  /** Mensaje de ocupado (C46), listo para reproducir. */
  async busy(): Promise<Greeting> {
    const text = this.busyText;
    return { text, audio: await this.audio(text) };
  }

  private get busyText(): string {
    return this.config.get<string>('GLOBALVOICE_BUSY_TEXT') || DEFAULT_BUSY_TEXT;
  }

  /** El saludo que corresponde a esta hora, listo para reproducir. */
  async current(now = new Date()): Promise<Greeting> {
    const text = this.text(this.period(now));
    return { text, audio: await this.audio(text) };
  }

  /** Mañana de 5 a 12, tarde de 12 a 20, noche de 20 a 5, en GLOBALVOICE_TIMEZONE. */
  period(now: Date): DayPeriod {
    const timeZone = this.config.get<string>('GLOBALVOICE_TIMEZONE', 'America/Argentina/Buenos_Aires');
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(now));
    if (hour >= 5 && hour < 12) return 'morning';
    if (hour >= 12 && hour < 20) return 'afternoon';
    return 'night';
  }

  text(period: DayPeriod): string {
    const template = this.config.get<string>('GLOBALVOICE_GREETING') || DEFAULT_TEMPLATE;
    return template.replace('{saludo}', SALUTATIONS[period]);
  }

  /** La tasa no entra en el nombre del archivo (el MP3 se decodifica a la tasa actual), pero sí en la memoria. */
  private key(text: string): string {
    return `${this.voice()}|${this.config.get<string>('CALL_AUDIO_SAMPLE_RATE', '')}|${text}`;
  }

  private audio(text: string): Promise<PcmAudio> {
    const key = this.key(text);
    let audio = this.cache.get(key);
    if (!audio) {
      audio = this.load(text, this.voice());
      this.cache.set(key, audio);
      audio.then(
        () => this.ready.add(key),
        // Si falla (TTS caído), que el próximo intento vuelva a probar.
        () => this.cache.delete(key),
      );
    }
    return audio;
  }

  /** Lo que define cómo suena: si cambia, el audio se genera de nuevo. */
  private voice(): string {
    return ttsVoiceKey(this.config);
  }

  private file(text: string, voice: string): string {
    const dir = resolve(this.config.get<string>('GLOBALVOICE_GREETING_DIR', './audio/greetings'));
    // Por lo que suena (speakable), no por el texto crudo: si cambia cómo se dice, se regraba.
    return join(dir, `${createHash('sha1').update(`${voice}|${speakable(text)}`).digest('hex').slice(0, 16)}.${ttsFileExtension(this.config)}`);
  }

  private async load(text: string, voice: string): Promise<PcmAudio> {
    const file = this.file(text, voice);
    const dir = resolve(this.config.get<string>('GLOBALVOICE_GREETING_DIR', './audio/greetings'));

    let mp3: Buffer;
    try {
      mp3 = await readFile(file);
    } catch {
      mp3 = await this.tts.synthesize(text);
      await mkdir(dir, { recursive: true });
      await writeFile(file, mp3);
      this.logger.log(`Audio grabado en ${file}: "${text}"`);
    }
    return this.speaker.decode(mp3);
  }
}

function isOn(value: string): boolean {
  return ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
}
