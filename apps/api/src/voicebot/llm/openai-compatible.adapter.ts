import { BadGatewayException } from '@nestjs/common';
import { readSse } from '../sse';
import { ThinkFilter } from './think-filter';
import { LlmAdapter, LlmRequest, postJson } from './llm-adapter';

/**
 * `POST {base}/chat/completions` con `stream: true` (SSE `choices[0].delta.content`). Sirve para
 * OpenAI, OpenRouter y la interfaz OpenAI de MiniMax (Text-01). El razonamiento que algunos modelos
 * mandan dentro del texto (<think>…</think>, M2.x) se filtra siempre: si no hay, no molesta.
 */
export class OpenAiCompatibleAdapter implements LlmAdapter {
  async *stream(request: LlmRequest, signal: AbortSignal): AsyncGenerator<string> {
    const body = await postJson(
      `${request.baseUrl}/chat/completions`,
      { authorization: `Bearer ${request.apiKey}` },
      {
        model: request.model,
        stream: true,
        max_tokens: request.maxTokens,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        messages: [{ role: 'system', content: request.system }, ...request.messages],
      },
      signal,
    );
    const filter = new ThinkFilter();
    for await (const data of readSse(body)) {
      if (data === '[DONE]') break;
      const json = JSON.parse(data) as {
        choices?: { delta?: { content?: string | null } }[];
        error?: { message?: string };
        base_resp?: { status_code?: number; status_msg?: string };
      };
      if (json.error) throw new BadGatewayException(`LLM: ${json.error.message ?? 'error en el stream'}`);
      // MiniMax a veces informa el error con HTTP 200 y base_resp.status_code != 0.
      if (json.base_resp?.status_code) {
        throw new BadGatewayException(`LLM: ${json.base_resp.status_code} ${json.base_resp.status_msg ?? ''}`.trim());
      }
      const text = filter.push(json.choices?.[0]?.delta?.content ?? '');
      if (text) yield text;
    }
    const rest = filter.flush();
    if (rest) yield rest;
  }
}
