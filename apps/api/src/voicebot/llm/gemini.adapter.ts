import { BadGatewayException } from '@nestjs/common';
import { readSse } from '../sse';
import { LlmAdapter, LlmRequest, postJson } from './llm-adapter';

/**
 * Gemini: `POST {base}/v1beta/models/{model}:streamGenerateContent?alt=sse` (API REST de Google AI,
 * key en `x-goog-api-key`). El system va en `systemInstruction` y los roles son `user`/`model`.
 * A los "flash" se les apaga el razonamiento (`thinkingBudget: 0`) por la misma razón que al M3: la
 * primera palabra. Los "pro" no aceptan 0, así que a esos no se les manda.
 */
export class GeminiAdapter implements LlmAdapter {
  async *stream(request: LlmRequest, signal: AbortSignal): AsyncGenerator<string> {
    const flash = /flash/i.test(request.model);
    const body = await postJson(
      `${request.baseUrl}/v1beta/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`,
      { 'x-goog-api-key': request.apiKey },
      {
        systemInstruction: { parts: [{ text: request.system }] },
        contents: request.messages.map((message) => ({
          role: message.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: message.content }],
        })),
        generationConfig: {
          maxOutputTokens: request.maxTokens,
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(flash ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
        },
      },
      signal,
    );
    for await (const data of readSse(body)) {
      const json = JSON.parse(data) as {
        candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
        error?: { message?: string };
      };
      if (json.error) throw new BadGatewayException(`LLM: ${json.error.message ?? 'error en el stream'}`);
      for (const part of json.candidates?.[0]?.content?.parts ?? []) {
        if (part.text && !part.thought) yield part.text;
      }
    }
  }
}
