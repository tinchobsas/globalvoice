import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { fakeConfig } from '../../config/testing';
import { CLOSING_RULE, VoiceLlmService } from '../voice-llm.service';

/**
 * El LLM de voz contra servidores HTTP falsos, uno por formato de proveedor (DA10, C53): qué URL,
 * headers y body arma cada adaptador, y cómo lee su streaming. Sin keys reales.
 */

interface Seen {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

let server: Server;
let base: string;
let seen: Seen[];
/** Lo que el servidor contesta: eventos SSE (cada uno un `data:`) o un HTTP de error. */
let reply: { status?: number; events?: unknown[]; text?: string };

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : {} });
      if (reply.status && reply.status >= 400) {
        res.writeHead(reply.status, { 'content-type': 'application/json' }).end(reply.text ?? '{"error":"x"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of reply.events ?? []) res.write(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  seen = [];
  reply = { events: [] };
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const collect = async (llm: VoiceLlmService) => {
  let out = '';
  for await (const text of llm.stream([{ role: 'user', content: 'hola' }, { role: 'assistant', content: 'hola, ¿qué tal?' }, { role: 'user', content: 'bien' }], undefined, 'DE PCI'))
    out += text;
  return out;
};
const service = (env: Record<string, string>) => new VoiceLlmService(fakeConfig({ GLOBALVOICE_SYSTEM_PROMPT: 'VOZ', ...env }));
const openAiDelta = (text: string) => ({ choices: [{ delta: { content: text } }] });

describe('VoiceLlmService por proveedor (DA10)', () => {
  it('openai: /chat/completions con Bearer, system primero, y lee choices.delta (sin <think>)', async () => {
    reply.events = [openAiDelta('<think>razono</think>Ho'), openAiDelta('la.'), '[DONE]'];
    const llm = service({ GLOBALVOICE_LLM_PROVIDER: 'openai', GLOBALVOICE_LLM_MODEL: 'gpt-x', GLOBALVOICE_LLM_API_KEY: 'k-openai', GLOBALVOICE_LLM_BASE_URL: `${base}/v1/` });
    expect(await collect(llm)).toBe('Hola.');

    const [req] = seen;
    expect(req.url).toBe('/v1/chat/completions');
    expect(req.headers.authorization).toBe('Bearer k-openai');
    expect(req.body).toMatchObject({ model: 'gpt-x', stream: true, max_tokens: 150 });
    const messages = req.body.messages as { role: string; content: string }[];
    expect(messages[0]).toEqual({ role: 'system', content: `VOZ\n\nDE PCI\n\n${CLOSING_RULE}` });
    expect(messages.slice(1).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  it('openrouter: mismo formato OpenAI', async () => {
    reply.events = [openAiDelta('Dale.'), '[DONE]'];
    const llm = service({ GLOBALVOICE_LLM_PROVIDER: 'openrouter', GLOBALVOICE_LLM_MODEL: 'meta/llama', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_BASE_URL: base, GLOBALVOICE_LLM_MAX_TOKENS: '90' });
    expect(await collect(llm)).toBe('Dale.');
    expect(seen[0].url).toBe('/chat/completions');
    expect(seen[0].body).toMatchObject({ model: 'meta/llama', max_tokens: 90 });
  });

  it('claude: /v1/messages con x-api-key, system aparte y sin el campo thinking', async () => {
    reply.events = [
      { type: 'message_start' },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'no se lee' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Buen día.' } },
      { type: 'message_stop' },
    ];
    const llm = service({ GLOBALVOICE_LLM_PROVIDER: 'claude', GLOBALVOICE_LLM_MODEL: 'claude-x', GLOBALVOICE_LLM_API_KEY: 'k-claude', GLOBALVOICE_LLM_BASE_URL: base });
    expect(await collect(llm)).toBe('Buen día.');
    const [req] = seen;
    expect(req.url).toBe('/v1/messages');
    expect(req.headers['x-api-key']).toBe('k-claude');
    expect(req.headers['anthropic-version']).toBe('2023-06-01');
    expect(req.body).toMatchObject({ model: 'claude-x', stream: true, system: `VOZ\n\nDE PCI\n\n${CLOSING_RULE}` });
    expect(req.body).not.toHaveProperty('thinking');
  });

  it('minimax (anthropic, default): /anthropic/v1/messages en la raíz del host y thinking disabled', async () => {
    reply.events = [{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hola.' } }];
    const llm = service({ GLOBALVOICE_LLM_PROVIDER: 'minimax', GLOBALVOICE_LLM_API_KEY: 'k-mm', GLOBALVOICE_LLM_BASE_URL: `${base}/v1` });
    expect(await collect(llm)).toBe('Hola.');
    expect(seen[0].url).toBe('/anthropic/v1/messages');
    expect(seen[0].body).toMatchObject({ model: 'MiniMax-M3', thinking: { type: 'disabled' } });
  });

  it('minimax con GLOBALVOICE_LLM_API=openai: /v1/chat/completions (Text-01)', async () => {
    reply.events = [openAiDelta('Hola.'), '[DONE]'];
    const llm = service({ GLOBALVOICE_LLM_PROVIDER: 'minimax', GLOBALVOICE_LLM_API: 'openai', GLOBALVOICE_LLM_MODEL: 'MiniMax-Text-01', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_BASE_URL: `${base}/v1` });
    expect(await collect(llm)).toBe('Hola.');
    expect(seen[0].url).toBe('/v1/chat/completions');
  });

  it('sin GLOBALVOICE_LLM_PROVIDER: MiniMax con las MINIMAX_LLM_* y la MINIMAX_API_KEY de siempre', async () => {
    reply.events = [{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hola.' } }];
    const llm = service({ MINIMAX_API_KEY: 'k-legacy', MINIMAX_BASE_URL: `${base}/v1`, MINIMAX_LLM_MODEL: 'MiniMax-M3' });
    expect(await collect(llm)).toBe('Hola.');
    expect(seen[0].url).toBe('/anthropic/v1/messages');
    expect(seen[0].headers['x-api-key']).toBe('k-legacy');
  });

  it('gemini: streamGenerateContent con SSE, x-goog-api-key, roles user/model y sin razonar en flash', async () => {
    reply.events = [
      { candidates: [{ content: { parts: [{ text: 'pienso', thought: true }, { text: '¿En qué ' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'te ayudo?' }] } }] },
    ];
    const llm = service({ GLOBALVOICE_LLM_PROVIDER: 'gemini', GLOBALVOICE_LLM_MODEL: 'gemini-2.5-flash', GLOBALVOICE_LLM_API_KEY: 'k-gem', GLOBALVOICE_LLM_BASE_URL: base });
    expect(await collect(llm)).toBe('¿En qué te ayudo?');
    const [req] = seen;
    expect(req.url).toBe('/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
    expect(req.headers['x-goog-api-key']).toBe('k-gem');
    expect(req.body).toMatchObject({
      systemInstruction: { parts: [{ text: `VOZ\n\nDE PCI\n\n${CLOSING_RULE}` }] },
      generationConfig: { maxOutputTokens: 150, thinkingConfig: { thinkingBudget: 0 } },
    });
    expect((req.body.contents as { role: string }[]).map((c) => c.role)).toEqual(['user', 'model', 'user']);
  });

  it('temperature (C73): la del nodo va a cada proveedor, acotada a 0–1; MiniMax con 0 va 0,01; sin ella no se manda', async () => {
    const withTemp = async (llm: VoiceLlmService, temperature?: number) => {
      for await (const text of llm.stream([{ role: 'user', content: 'hola' }], undefined, 'DE PCI', temperature)) void text;
    };
    reply.events = [openAiDelta('Hola.'), '[DONE]'];
    await withTemp(service({ GLOBALVOICE_LLM_PROVIDER: 'openai', GLOBALVOICE_LLM_MODEL: 'gpt-x', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_BASE_URL: base }), 0.2);
    expect(seen[0].body.temperature).toBe(0.2);
    reply.events = [{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hola.' } }];
    await withTemp(service({ GLOBALVOICE_LLM_PROVIDER: 'claude', GLOBALVOICE_LLM_MODEL: 'claude-x', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_BASE_URL: base }), 1.7);
    expect(seen[1].body.temperature).toBe(1);
    await withTemp(service({ GLOBALVOICE_LLM_PROVIDER: 'minimax', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_BASE_URL: `${base}/v1` }), 0);
    expect(seen[2].body.temperature).toBe(0.01);
    reply.events = [{ candidates: [{ content: { parts: [{ text: 'Hola.' }] } }] }];
    await withTemp(service({ GLOBALVOICE_LLM_PROVIDER: 'gemini', GLOBALVOICE_LLM_MODEL: 'gemini-2.5-pro', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_BASE_URL: base }), 0.3);
    expect(seen[3].body.generationConfig).toEqual({ maxOutputTokens: 150, temperature: 0.3 });
    reply.events = [openAiDelta('Hola.'), '[DONE]'];
    await withTemp(service({ GLOBALVOICE_LLM_PROVIDER: 'openai', GLOBALVOICE_LLM_MODEL: 'gpt-x', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_BASE_URL: base }));
    expect(seen[4].body).not.toHaveProperty('temperature');
  });

  it('gemini pro: no se le apaga el razonamiento (no acepta thinkingBudget 0)', async () => {
    reply.events = [{ candidates: [{ content: { parts: [{ text: 'Hola.' }] } }] }];
    await collect(service({ GLOBALVOICE_LLM_PROVIDER: 'gemini', GLOBALVOICE_LLM_MODEL: 'gemini-2.5-pro', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_BASE_URL: base }));
    expect(seen[0].body.generationConfig).toEqual({ maxOutputTokens: 150 });
  });

  it('errores: HTTP 401 y un error dentro del stream son falla del turno', async () => {
    reply = { status: 401, text: '{"error":"invalid key"}' };
    const openai = service({ GLOBALVOICE_LLM_PROVIDER: 'openai', GLOBALVOICE_LLM_MODEL: 'm', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_BASE_URL: base });
    await expect(collect(openai)).rejects.toThrow(/HTTP 401/);

    reply = { events: [{ type: 'error', error: { type: 'overloaded_error', message: 'ocupado' } }] };
    const claude = service({ GLOBALVOICE_LLM_PROVIDER: 'claude', GLOBALVOICE_LLM_MODEL: 'm', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_BASE_URL: base });
    await expect(collect(claude)).rejects.toThrow(/overloaded_error/);

    reply = { events: [{ error: { message: 'quota' } }] };
    const gemini = service({ GLOBALVOICE_LLM_PROVIDER: 'gemini', GLOBALVOICE_LLM_MODEL: 'm', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_BASE_URL: base });
    await expect(collect(gemini)).rejects.toThrow(/quota/);
  });

  it('opencodego no es apto para voz; sin key o sin modelo no se llama a nadie', async () => {
    await expect(collect(service({ GLOBALVOICE_LLM_PROVIDER: 'opencodego', GLOBALVOICE_LLM_API_KEY: 'k', GLOBALVOICE_LLM_MODEL: 'm' }))).rejects.toThrow(/opencodego/);
    await expect(collect(service({ GLOBALVOICE_LLM_PROVIDER: 'openai', GLOBALVOICE_LLM_MODEL: 'm' }))).rejects.toThrow(/GLOBALVOICE_LLM_API_KEY/);
    await expect(collect(service({ GLOBALVOICE_LLM_PROVIDER: 'gemini', GLOBALVOICE_LLM_API_KEY: 'k' }))).rejects.toThrow(/GLOBALVOICE_LLM_MODEL/);
    expect(seen).toHaveLength(0);
  });

  it('la key nunca va al log', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    reply.events = [openAiDelta('Hola.'), '[DONE]'];
    await collect(service({ GLOBALVOICE_LLM_PROVIDER: 'openai', GLOBALVOICE_LLM_MODEL: 'gpt-x', GLOBALVOICE_LLM_API_KEY: 'sk-secreta-123', GLOBALVOICE_LLM_BASE_URL: base }));
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('sk-secreta-123');
  });
});
