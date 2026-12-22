import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** `apps/api/logs/voicebot.log`, sea cual sea el directorio desde el que se lanzó (src/ o dist/). */
export const LOG_FILE = resolve(__dirname, '..', 'logs', 'voicebot.log');

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;

/**
 * Copia stdout y stderr al log (append, sin colores), además de la consola: así el log queda en
 * disco aunque la API se lance sin `Tee-Object` (npm, el IDE, un servicio). Si el archivo no se
 * puede abrir, sigue solo por consola.
 */
export function teeToLogFile(file = LOG_FILE): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    return;
  }
  const out = createWriteStream(file, { flags: 'a' });
  let broken = false;
  out.on('error', (err) => {
    if (broken) return;
    broken = true;
    process.stderr.write(`No se pudo escribir ${file}: ${err.message}; el log sigue solo por consola\n`);
  });
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (!broken) {
        const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        out.write(text.replace(ANSI, ''));
      }
      return write(chunk, ...rest);
    }) as typeof stream.write;
  }
}
