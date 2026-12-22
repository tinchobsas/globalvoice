import { ChildProcess, spawn, SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeConfig } from '../config/testing';
import { PiperSupervisor } from './piper-supervisor.service';

/** Un "servidor de Piper" de mentira: node que contesta GET /info en el puerto que le pasan. */
const FAKE_SERVER = `
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
require('http').createServer((req, res) => res.end('{}')).listen(port, '127.0.0.1');
`;

class TestSupervisor extends PiperSupervisor {
  launched: ChildProcess[] = [];
  protected launch(_command: string, args: string[], options: SpawnOptions): ChildProcess {
    const child = spawn(process.execPath, ['-e', FAKE_SERVER, '--', ...args], options);
    this.launched.push(child);
    return child;
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

async function answers(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/info`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false;
  }
}

async function until(check: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('no pasó a tiempo');
    await new Promise((done) => setTimeout(done, 50));
  }
}

describe('PiperSupervisor (C68)', () => {
  let home: string;
  let env: Record<string, string>;
  let port: number;
  const supervisors: PiperSupervisor[] = [];
  const servers: Server[] = [];

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'piper-'));
    // El venv y la voz "ya instalados": no se baja nada.
    const python = join(home, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    mkdirSync(join(python, '..'), { recursive: true });
    writeFileSync(python, '');
    mkdirSync(join(home, 'voices'));
    writeFileSync(join(home, 'voices', 'es_AR-daniela-high.onnx'), '');
    port = await freePort();
    env = { GLOBALVOICE_TTS_PROVIDER: 'piper', PIPER_URL: `http://127.0.0.1:${port}`, PIPER_HOME: home };
  });

  afterEach(async () => {
    for (const supervisor of supervisors.splice(0)) await supervisor.onModuleDestroy();
    for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
    // Windows tarda en soltar la carpeta de un proceso recién terminado.
    rmSync(home, { recursive: true, force: true, maxRetries: 60, retryDelay: 100 });
  });

  function build(): TestSupervisor {
    const supervisor = new TestSupervisor(fakeConfig(env));
    supervisors.push(supervisor);
    return supervisor;
  }

  it('con piper lo levanta en el puerto de PIPER_URL; con minimax lo baja', async () => {
    const supervisor = build();
    const ready = jest.fn();
    supervisor.onReady(ready);

    await supervisor.reconcile();
    expect(supervisor.launched).toHaveLength(1);
    expect(supervisor.ready).toBe(true);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(await answers(port)).toBe(true);
    expect(existsSync(join(home, 'server.pid'))).toBe(true);

    await supervisor.reconcile(); // sigue arriba: no levanta otro
    expect(supervisor.launched).toHaveLength(1);

    env.GLOBALVOICE_TTS_PROVIDER = 'minimax';
    await supervisor.reconcile();
    expect(supervisor.ready).toBe(false);
    await until(async () => !(await answers(port)));
    expect(existsSync(join(home, 'server.pid'))).toBe(false);
  });

  it('si se cae estando en piper, lo vuelve a levantar', async () => {
    const supervisor = build();
    await supervisor.reconcile();
    supervisor.launched[0].kill();
    await until(() => supervisor.launched.length === 2 && supervisor.ready);
    expect(await answers(port)).toBe(true);
  });

  it('uno ajeno que ya escucha en el puerto se usa y no se baja', async () => {
    const foreign = createServer((_req, res) => res.end('{}'));
    servers.push(foreign);
    await new Promise<void>((done) => foreign.listen(port, '127.0.0.1', done));

    const supervisor = build();
    await supervisor.reconcile();
    expect(supervisor.launched).toHaveLength(0);
    expect(supervisor.ready).toBe(true);

    env.GLOBALVOICE_TTS_PROVIDER = 'minimax';
    await supervisor.reconcile();
    expect(await answers(port)).toBe(true);
  });

  it('baja el que dejó un arranque anterior del voicebot (pid file)', async () => {
    const first = build();
    await first.reconcile();
    const pid = first.launched[0].pid;
    // El proceso anterior murió sin bajarlo (reinicio del watch): solo queda el pid file.
    (first as unknown as { child?: ChildProcess; owned?: unknown }).child = undefined;
    (first as unknown as { owned?: unknown }).owned = undefined;
    (first as unknown as { stopped: boolean }).stopped = true;

    const second = build();
    await second.reconcile();
    expect(second.launched).toHaveLength(0); // lo adoptó
    env.GLOBALVOICE_TTS_PROVIDER = 'minimax';
    await second.reconcile();
    await until(async () => !(await answers(port)));
    expect(pid).toBeDefined();
  });

  it('PIPER_URL de otro host: no lo levanta, solo informa', async () => {
    env.PIPER_URL = 'http://10.255.255.1:5000';
    const supervisor = build();
    await supervisor.reconcile();
    expect(supervisor.launched).toHaveLength(0);
    expect(supervisor.ready).toBe(false);
  });
});
