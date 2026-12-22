import { BadGatewayException } from '@nestjs/common';
import { readSse } from '../sse';
import { LlmAdapter, LlmRequest, postJson } from './llm-adapter';

/**
 * `POST {base}/v1/messages` con `stream: true` (SSE `content_block_delta` / `text_delta`). Sirve
 * para Claude y para la interfaz Anthropic de MiniMax. Con `disableThinking` (MiniMax-M3) se manda
 * `thinking: {type: disabled}`: es lo que hace que el M3 conteste en ~1 s (docs/LATENCIA.md). A
 * Claude no se le manda: sin el campo, no razona.
 */
export class AnthropicAdapter implements LlmAdapter {
  constructor(private readonly disableThinking = false) {}

  async *stream(request: LlmRequest, signal: AbortSignal): AsyncGenerator<string> {
    const body = await postJson(
      `${request.baseUrl}/v1/messages`,
      { 'x-api-key': request.apiKey, 'anthropic-version': '2023-06-01' },
      {
        model: request.model,
        stream: true,
        max_tokens: request.maxTokens,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        system: request.system,
        ...(this.disableThinking ? { thinking: { type: 'disabled' } } : {}),
        messages: request.messages,
      },
      signal,
    );
    for await (const data of readSse(body)) {
      const json = JSON.parse(data) as {
        type?: string;
        delta?: { type?: string; text?: string };
        error?: { type?: string; message?: string };
      };
      if (json.type === 'error') throw new BadGatewayException(`LLM: ${json.error?.type ?? ''} ${json.error?.message ?? ''}`.trim());
      // Solo texto: un `thinking_delta` (si viniera) no se lee en voz alta.
      if (json.type === 'content_block_delta' && json.delta?.type === 'text_delta' && json.delta.text) yield json.delta.text;
    }
  }
}
