/**
 * Lee un stream Server-Sent Events y devuelve el `data:` de cada evento. Lo usan el LLM y el
 * TTS de MiniMax en modo streaming. Los eventos se separan con una línea vacía; un evento
 * puede llegar partido entre dos chunks de red.
 */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const data = dataOf(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
      if (data) yield data;
    }
  }
  const data = dataOf(buffer + decoder.decode());
  if (data) yield data;
}

function dataOf(event: string): string {
  return event
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')
    .trim();
}
