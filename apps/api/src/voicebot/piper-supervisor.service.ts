import { ChildProcess, spawn, spawnSync, SpawnOptions } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { ttsProvider } from './tts.service';

/** Si cambia alguna, se revisa si el servidor de Piper tiene que estar arriba, dónde y con qué voz. */
const KEYS = ['GLOBALVOICE_TTS_PROVIDER', 'PIPER_URL', 'PIPER_VOICE'];
const DEFAULT_VOICE = 'es_AR-daniela-high';
/** Cada cuánto se mira si sigue vivo (GET /info, local: no cuesta nada). */
const CHECK_EVERY_MS = 5000;
/** La primera vez que carga una voz "high" tarda unos segundos. */
const START_TIMEOUT_MS = 60_000;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** Para bajar el venv, instalar piper-tts o bajar una voz. */
const SETUP_TIMEOUT_MS = 15 * 60_000;
/** Un id de voz del catálogo de Piper; pasa como argumento de un proceso. */
const VOICE_ID = /^[A-Za-z]{2,3}_[A-Za-z]{2}-[A-Za-z0-9_]+-(x_low|low|medium|high)$/;

interface PidFile {
  pid: number;
  host: string;
  port: number;
}

/**
 * C68: el voicebot levanta y baja el servidor de Piper según GLOBALVOICE_TTS_PROVIDER (caliente).
 * - Con `piper`, lo levanta en el host y puerto de PIPER_URL (tiene que ser este host) y lo vuelve
 *   a levantar si se cae (1 → 30 s). Mientras tanto, cada oración en vivo sale por MiniMax (C66).
 * - Con `minimax`, lo baja, solo si lo levantó él: el pid queda en `PIPER_HOME/server.pid`, así
 *   también baja el que dejó un proceso anterior (reinicio del watch, caída). Uno ajeno que ya
 *   escuche en ese puerto se usa y no se toca.
 * - La voz se baja del catálogo la primera vez que se elige; el servidor la carga al pedirla, sin
 *   reiniciar. La primera vez también arma el venv (`PIPER_HOME/venv`, piper-tts + flask).
 * - Avisa a `onReady` cada vez que pasa a responder: los pregrabados esperan a eso (no se graban
 *   con Piper caído, ni con la voz de MiniMax).
 */
@Injectable()
export class PiperSupervisor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PiperSupervisor.name);
  private child?: ChildProcess;
  /** El proceso que levantó este voicebot (o uno anterior, por el pid file). */
  private owned?: PidFile;
  private up = false;
  private retryMs = RETRY_MIN_MS;
  private retryAt = 0;
  private timer?: NodeJS.Timeout;
  private running: Promise<void> = Promise.resolve();
  private pending = false;
  private stopped = false;
  private unwatch?: () => void;
  private warnedRemote?: string;
  private warnedForeign = false;
  private readonly listeners = new Set<() => void>();
  private readonly downloaded = new Set<string>();

  constructor(private readonly config: VoicebotConfig) {}

  onModuleInit(): void {
    this.unwatch = this.config.watch(KEYS, () => this.reconcile());
    this.timer = setInterval(() => this.reconcile(), CHECK_EVERY_MS);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    this.unwatch?.();
    clearInterval(this.timer);
    await this.running.catch(() => undefined);
    this.stop('el voicebot se apaga');
  }

  /** El servidor contesta (último chequeo). Con minimax, false. */
  get ready(): boolean {
    return this.up;
  }

  /** `fn` cada vez que Piper pasa a responder. Devuelve cómo darse de baja. */
  onReady(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Una pasada a la vez; si llega otra mientras tanto, se hace una más al terminar. */
  reconcile(): Promise<void> {
    if (this.stopped) return this.running;
    if (this.pending) return this.running;
    this.pending = true;
    this.running = this.running
      .then(() => {
        this.pending = false;
        return this.step();
      })
      .catch((error: unknown) => this.logger.error(`Piper: ${(error as Error).message}`));
    return this.running;
  }

  private async step(): Promise<void> {
    if (this.stopped) return;
    if (ttsProvider(this.config) !== 'piper') {
      this.setUp(false);
      this.stop(`el proveedor de TTS es ${ttsProvider(this.config)}`);
      return;
    }
    const target = this.target();
    if (!target) {
      this.setUp(false);
      return;
    }
    // Lo que levantamos escucha en otro lado (cambió PIPER_URL): se baja y se levanta en el nuevo.
    const owned = this.owned ?? this.readPidFile();
    if (owned && (owned.host !== target.host || owned.port !== target.port)) {
      this.owned = owned;
      this.stop('cambió PIPER_URL');
    }

    const voice = this.voice();
    if (await this.answers(target)) {
      if (!this.owned) this.adopt(target);
      if (voice) await this.ensureVoice(voice);
      this.setUp(true);
      this.retryMs = RETRY_MIN_MS;
      return;
    }

    this.setUp(false);
    if (!target.local) return; // no es de este host: solo se informa en /health
    if (Date.now() < this.retryAt) return;
    if (this.owned && !this.child) this.stop('no responde'); // uno nuestro de antes, colgado
    try {
      await this.start(target, voice ?? DEFAULT_VOICE);
      this.retryMs = RETRY_MIN_MS;
      this.setUp(true);
    } catch (error) {
      this.logger.error(`No se pudo levantar Piper: ${(error as Error).message}. Reintento en ${this.retryMs / 1000} s`);
      this.stop('no arrancó');
      this.retryAt = Date.now() + this.retryMs;
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
    }
  }

  private async start(target: Target, voice: string): Promise<void> {
    const python = await this.ensureVenv();
    await this.ensureVoice(voice);
    const home = this.home();
    const out = openSync(join(home, 'server.log'), 'a');
    const args = ['-m', 'piper.http_server', '--host', target.host, '--port', String(target.port), '--data-dir', this.voicesDir(), '-m', voice];
    this.logger.log(`Levantando Piper en ${target.host}:${target.port} (voz ${voice}); su log en ${join(home, 'server.log')}`);
    let child: ChildProcess;
    try {
      child = this.launch(python, args, { stdio: ['ignore', out, out], windowsHide: true });
    } finally {
      closeSync(out);
    }
    if (!child.pid) throw new Error('el proceso no arrancó');
    this.child = child;
    this.owned = { pid: child.pid, host: target.host, port: target.port };
    writeFileSync(this.pidFile(), JSON.stringify(this.owned));
    let exited: string | undefined;
    child.once('error', (error) => (exited = error.message));
    child.once('exit', (code, signal) => {
      exited = `salió con ${signal ?? code}`;
      if (this.child !== child) return;
      this.child = undefined;
      this.owned = undefined;
      this.removePidFile();
      if (this.stopped) return;
      this.logger.warn(`Piper se cayó (${exited}): las oraciones salen por MiniMax hasta que vuelva`);
      this.setUp(false);
      this.retryAt = Date.now() + this.retryMs;
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
      setTimeout(() => void this.reconcile(), this.retryAt - Date.now() + 10).unref();
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (exited) throw new Error(`el proceso ${exited} (ver server.log)`);
      if (this.stopped) throw new Error('el voicebot se apaga');
      if (await this.answers(target)) {
        this.logger.log(`Piper listo en ${target.host}:${target.port} (pid ${child.pid})`);
        return;
      }
      await sleep(500);
    }
    throw new Error(`no respondió en ${START_TIMEOUT_MS / 1000} s`);
  }

  /** Arranca el proceso del servidor (los tests lo reemplazan por uno falso). */
  protected launch(command: string, args: string[], options: SpawnOptions): ChildProcess {
    return spawn(command, args, options);
  }

  /** Baja el proceso que levantó este voicebot (o uno anterior, por el pid file). Uno ajeno, nunca. */
  private stop(reason: string): void {
    const owned = this.owned ?? this.readPidFile();
    const child = this.child;
    this.child = undefined;
    this.owned = undefined;
    if (!owned) return;
    this.removePidFile();
    if (child && child.exitCode !== null) return;
    if (killTree(owned.pid)) this.logger.log(`Piper bajado (pid ${owned.pid}): ${reason}`);
  }

  /** Ya escucha y el pid file dice que es nuestro (de un arranque anterior): pasa a ser nuestro. */
  private adopt(target: Target): void {
    const previous = this.readPidFile();
    if (previous && previous.host === target.host && previous.port === target.port && alive(previous.pid)) {
      this.owned = previous;
      this.logger.log(`Piper ya estaba arriba (pid ${previous.pid}, lo levantó un arranque anterior del voicebot)`);
    } else if (!this.warnedForeign) {
      this.warnedForeign = true;
      this.logger.log(`Piper ya responde en ${target.host}:${target.port} y no lo levantó el voicebot: se usa, pero no se baja`);
    }
  }

  private async ensureVenv(): Promise<string> {
    const python = join(this.home(), 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    if (existsSync(python)) return python;
    const base = this.config.get<string>('PIPER_BOOTSTRAP_PYTHON') || (process.platform === 'win32' ? 'python' : 'python3');
    this.logger.log(`Primera vez: armando el venv de Piper en ${join(this.home(), 'venv')} (instala piper-tts, unos minutos)`);
    await run(base, ['-m', 'venv', join(this.home(), 'venv')], this.home());
    await run(python, ['-m', 'pip', 'install', '--quiet', 'piper-tts', 'flask'], this.home());
    return python;
  }

  /** Baja la voz del catálogo si no está. El servidor la carga la primera vez que se la pide. */
  private async ensureVoice(voice: string): Promise<void> {
    if (this.downloaded.has(voice)) return;
    if (!existsSync(join(this.voicesDir(), `${voice}.onnx`))) {
      const python = await this.ensureVenv();
      this.logger.log(`Bajando la voz de Piper ${voice}`);
      await run(python, ['-m', 'piper.download_voices', '--download-dir', this.voicesDir(), voice], this.home());
    }
    this.downloaded.add(voice);
  }

  private async answers(target: Target): Promise<boolean> {
    try {
      const response = await fetch(`http://${hostForUrl(target.host)}:${target.port}/info`, { signal: AbortSignal.timeout(2000) });
      return response.ok;
    } catch {
      return false;
    }
  }

  private setUp(up: boolean): void {
    const was = this.up;
    this.up = up;
    if (up && !was) for (const fn of this.listeners) fn();
  }

  private target(): Target | undefined {
    const raw = this.config.get<string>('PIPER_URL');
    if (!raw) return undefined;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      this.warnOnce(`PIPER_URL no es una URL válida: no se levanta Piper`);
      return undefined;
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    const local = isLocalHost(host);
    if (!local) this.warnOnce(`PIPER_URL apunta a ${host}, que no es este host: Piper no se levanta desde acá, solo se usa`);
    return { host, port, local };
  }

  private voice(): string | undefined {
    const voice = this.config.get<string>('PIPER_VOICE', DEFAULT_VOICE).trim();
    if (VOICE_ID.test(voice)) return voice;
    this.warnOnce(`PIPER_VOICE "${voice}" no es un id de voz de Piper: no se baja`);
    return undefined;
  }

  private warnOnce(message: string): void {
    if (this.warnedRemote === message) return;
    this.warnedRemote = message;
    this.logger.warn(message);
  }

  private home(): string {
    const home = resolve(this.config.get<string>('PIPER_HOME') || '.piper');
    mkdirSync(home, { recursive: true });
    return home;
  }

  private voicesDir(): string {
    const dir = join(this.home(), 'voices');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private pidFile(): string {
    return join(this.home(), 'server.pid');
  }

  private readPidFile(): PidFile | undefined {
    try {
      const data = JSON.parse(readFileSync(this.pidFile(), 'utf8')) as PidFile;
      if (Number.isInteger(data.pid) && alive(data.pid)) return data;
    } catch {
      return undefined;
    }
    this.removePidFile();
    return undefined;
  }

  private removePidFile(): void {
    rmSync(this.pidFile(), { force: true });
  }
}

interface Target {
  host: string;
  port: number;
  /** De este host: el voicebot lo puede levantar. */
  local: boolean;
}

function isLocalHost(host: string): boolean {
  if (['localhost', '127.0.0.1', '::1', '0.0.0.0', '::'].includes(host)) return true;
  return Object.values(networkInterfaces()).some((list) => list?.some((iface) => iface.address === host));
}

function hostForUrl(host: string): string {
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::') return '[::1]';
  return host.includes(':') ? `[${host}]` : host;
}

/**
 * Baja el proceso y sus hijos. En Windows el python.exe de un venv es un lanzador que abre el
 * python de verdad como hijo (el que escucha en el puerto): matar solo el lanzador lo deja vivo.
 */
function killTree(pid: number): boolean {
  if (!alive(pid)) return false;
  if (process.platform === 'win32') {
    return spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).status === 0;
  }
  try {
    process.kill(pid);
    return true;
  } catch {
    return false;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** Un comando de instalación, con tope. Su salida no se loguea entera: solo el final si falla. */
function run(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const keep = (chunk: Buffer) => (tail = (tail + chunk.toString('utf8')).slice(-500));
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const timer = setTimeout(() => child.kill(), SETUP_TIMEOUT_MS);
    child.once('error', (error) => {
      clearTimeout(timer);
      fail(new Error(`${command}: ${error.message}`));
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) done();
      else fail(new Error(`${[command, ...args.slice(0, 3)].join(' ')} salió con ${code}: ${tail.trim()}`));
    });
  });
}
