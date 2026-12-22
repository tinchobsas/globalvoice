import { BadGatewayException } from '@nestjs/common';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** Un pedido al LLM de voz, ya resuelto contra la config (proveedor, modelo, key, URL). */
export interface LlmRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  /** C73: la del nodo de pci; sin ella, la del proveedor. */
  temperature?: number;
  system: string;
  messages: ChatMessage[];
}

/** Un proveedor con streaming: devuelve el texto de a pedazos, a medida que llega (DA10). */
export interface LlmAdapter {
  stream(request: LlmRequest, signal: AbortSignal): AsyncGenerator<string>;
}

const TIMEOUT_MS = 30_000;

/** POST JSON con timeout propio. Un error de red o un HTTP != 2xx es una falla del turno. */
export async function postJson(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  }).catch((error: unknown) => {
    if (signal.aborted) throw error;
    throw new BadGatewayException(`No se pudo llamar al LLM: ${(error as Error).message}`);
  });
  if (!response.ok || !response.body) {
    // El cuerpo del error no trae secrets (no es la config): se recorta y se loguea.
    throw new BadGatewayException(`LLM respondió HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  return response.body;
}
