import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { AnthropicAdapter } from './llm/anthropic.adapter';
import { GeminiAdapter } from './llm/gemini.adapter';
import { ChatMessage, LlmAdapter, LlmRequest } from './llm/llm-adapter';
import { OpenAiCompatibleAdapter } from './llm/openai-compatible.adapter';

export type { ChatMessage } from './llm/llm-adapter';
export { stripThinking, ThinkFilter } from './llm/think-filter';

/**
 * Pensado para ser leído en voz alta: corto y sin formato. GLOBALVOICE_SYSTEM_PROMPT lo pisa.
 * Con "una o dos oraciones" a secas el modelo igual contestaba 3-4 y, en instrucciones con
 * pasos, los recitaba todos: por eso el tope de palabras y "solo el primer paso".
 * Sin la regla de "no tenés información en tiempo real" inventaba datos actuales (técnico
 * de un club, fechas de partidos) con total seguridad, y ofrecía "buscar" cosas.
 * "Solo castellano… ni siquiera sueltas": aun con "no uses palabras en otros idiomas", el M3 metía
 * a veces una palabra en inglés ("desde cuándo te started?") y el TTS leía toda la oración con
 * acento inglés (2026-10-24).
 */
const DEFAULT_SYSTEM_PROMPT =
  'Sos un asistente de voz que atiende una llamada telefónica. Respondé siempre en español ' +
  'rioplatense, en una o dos oraciones cortas y naturales, de no más de 35 palabras en total. ' +
  'Si la respuesta tiene varios pasos, decí solo el primero y preguntá si quiere seguir. Hacé ' +
  'como mucho una pregunta por respuesta. No uses markdown, listas, emojis, símbolos ni palabras ' +
  'en otros idiomas: tu respuesta se va a leer en voz alta. Si no entendiste lo que te dijeron, ' +
  'pedí que lo repitan. No tenés acceso a internet ni a información en tiempo real: si te piden ' +
  'datos que cambian, como resultados, fechas de partidos, quién ocupa un cargo, precios o ' +
  'noticias, decí que no tenés esa información actualizada en vez de inventarla. No ofrezcas ' +
  'buscar, consultar ni hacer cosas que no podés hacer. Hablá solo en castellano rioplatense: ' +
  'nunca uses palabras en inglés ni en otro idioma, ni siquiera sueltas; si no te sale una palabra ' +
  'en castellano, decilo de otra forma.';

/**
 * Cierra SIEMPRE el system, después de lo que agregue pci (guided/delegate) o de un
 * GLOBALVOICE_SYSTEM_PROMPT propio: lo último que lee el modelo manda. Con la regla de idioma solo en
 * el medio, un systemPrompt o un context de pci (a veces en inglés) la tapaban y el M3 contestó
 * entero en inglés (prueba en vivo de H3, 2026-10-24).
 */
export const CLOSING_RULE =
  'Cómo responder (vale por sobre todo lo anterior): en castellano rioplatense, una o dos oraciones ' +
  'cortas para leer en voz alta, sin palabras en inglés ni en otro idioma aunque la información de ' +
  'referencia esté en otro idioma. Nunca digas que hiciste algo que no hiciste (derivar, transferir, ' +
  'crear un ticket, agendar): solo podés confirmar una acción si la indicación del flujo dice que ya ' +
  'se hizo. Si te piden algo así, decí que desde acá no lo podés hacer.';

/** Proveedores de voz (DA10). opencodego no: sin chat en streaming (sesiones) y razona minutos. */
export type VoiceLlmProvider = 'openai' | 'gemini' | 'claude' | 'openrouter' | 'minimax';

const ALIASES: Record<string, VoiceLlmProvider> = {
  openai: 'openai',
  gemini: 'gemini',
  google: 'gemini',
  claude: 'claude',
  anthropic: 'claude',
  openrouter: 'openrouter',
  minimax: 'minimax',
};

/** URL oficial de cada proveedor, si pci no manda GLOBALVOICE_LLM_BASE_URL. */
const BASE_URLS: Record<VoiceLlmProvider, string> = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  claude: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
  minimax: 'https://api.minimax.io/v1',
};

/** Lo que define una llamada al LLM, resuelto contra la config de este momento (caliente). */
interface Resolved {
  adapter: LlmAdapter;
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
}

/**
 * LLM de voz, siempre en streaming (docs/LATENCIA.md), de cualquiera de los proveedores de pci
 * (contrato DA10, C53). El proveedor sale de GLOBALVOICE_LLM_PROVIDER y se lee en cada pedido (pci lo
 * cambia en caliente); cada uno va por su adaptador:
 * - openai, openrouter y minimax con GLOBALVOICE_LLM_API=openai → `/chat/completions`;
 * - claude y minimax con GLOBALVOICE_LLM_API=anthropic (default) → `/v1/messages`. MiniMax-M3 por esta
 *   interfaz y con `thinking: disabled` es lo único medido sin razonamiento: 1.ª palabra en ~0,6-0,9 s;
 *   por la OpenAI el M3 y los M2.x razonan (2-4 s);
 * - gemini → `streamGenerateContent` con SSE.
 * Sin GLOBALVOICE_LLM_PROVIDER (modo local, o un pci anterior a C53) se usa MiniMax con las
 * MINIMAX_LLM_* y la MINIMAX_API_KEY de siempre. La key nunca se loguea.
 */
@Injectable()
export class VoiceLlmService {
  private readonly logger = new Logger(VoiceLlmService.name);
  private readonly openAi = new OpenAiCompatibleAdapter();
  private readonly anthropic = new AnthropicAdapter();
  private readonly minimaxAnthropic = new AnthropicAdapter(true);
  private readonly gemini = new GeminiAdapter();

  constructor(private readonly config: VoicebotConfig) {}

  /**
   * La respuesta de a pedazos, a medida que el modelo la genera, ya sin razonamiento.
   * `extraSystem` se suma al prompt de voz (contrato §5.4: el de pci dice de qué hablar, el de
   * voz cómo), nunca lo reemplaza. CLOSING_RULE va siempre al final. `temperature` (C73) es la del
   * nodo de pci: acotada a 0–1 (rango común de los proveedores), y MiniMax no acepta 0.
   */
  async *stream(messages: ChatMessage[], signal?: AbortSignal, extraSystem?: string, temperature?: number): AsyncGenerator<string> {
    const startedAt = Date.now();
    const target = this.resolve();
    const request: LlmRequest = {
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      model: target.model,
      maxTokens: target.maxTokens,
      ...(temperature !== undefined ? { temperature: voiceTemperature(temperature, target.label) } : {}),
      system: [this.systemPrompt, extraSystem, CLOSING_RULE].filter(Boolean).join('\n\n'),
      messages,
    };
    let answer = '';
    for await (const text of target.adapter.stream(request, signal ?? new AbortController().signal)) {
      answer += text;
      yield text;
    }
    this.logger.log(`LLM ${target.label} terminó en ${Date.now() - startedAt} ms: "${answer.trim().slice(0, 400)}"`);
  }

  private get systemPrompt(): string {
    return this.config.get<string>('GLOBALVOICE_SYSTEM_PROMPT') || DEFAULT_SYSTEM_PROMPT;
  }

  private resolve(): Resolved {
    const raw = this.config.get<string>('GLOBALVOICE_LLM_PROVIDER', '').trim().toLowerCase();
    if (!raw) return this.legacyMinimax();
    const provider = ALIASES[raw];
    if (!provider) {
      throw new BadGatewayException(
        raw.startsWith('opencode')
          ? 'El LLM de voz no puede ser opencodego: no tiene chat en streaming (elegí otro proveedor en pci)'
          : `Proveedor de LLM de voz desconocido: ${raw}`,
      );
    }
    const apiKey = this.config.get<string>('GLOBALVOICE_LLM_API_KEY', '');
    const model = this.config.get<string>('GLOBALVOICE_LLM_MODEL', provider === 'minimax' ? 'MiniMax-M3' : '');
    if (!apiKey) throw new BadGatewayException(`Falta GLOBALVOICE_LLM_API_KEY para el LLM de voz (${provider})`);
    if (!model) throw new BadGatewayException(`Falta GLOBALVOICE_LLM_MODEL para el LLM de voz (${provider})`);
    const baseUrl = (this.config.get<string>('GLOBALVOICE_LLM_BASE_URL', '') || BASE_URLS[provider]).replace(/\/+$/, '');
    const maxTokens = Number(this.config.get<string>('GLOBALVOICE_LLM_MAX_TOKENS', '150')) || 150;
    if (provider === 'minimax') {
      return this.minimax(baseUrl, apiKey, model, maxTokens, this.config.get<string>('GLOBALVOICE_LLM_API', 'anthropic'));
    }
    const adapter = provider === 'claude' ? this.anthropic : provider === 'gemini' ? this.gemini : this.openAi;
    return { adapter, label: `${provider}/${model}`, baseUrl, apiKey, model, maxTokens };
  }

  /** Antes de C53 (o en modo local): MiniMax con sus claves de siempre. */
  private legacyMinimax(): Resolved {
    return this.minimax(
      this.config.get<string>('MINIMAX_BASE_URL', BASE_URLS.minimax).replace(/\/+$/, ''),
      this.config.getOrThrow<string>('MINIMAX_API_KEY'),
      this.config.get<string>('MINIMAX_LLM_MODEL', 'MiniMax-M3'),
      Number(this.config.get<string>('MINIMAX_LLM_MAX_TOKENS', '150')) || 150,
      this.config.get<string>('MINIMAX_LLM_API', 'anthropic'),
    );
  }

  /** MiniMax: la base apunta a /v1; la interfaz Anthropic vive en la raíz del host, bajo /anthropic. */
  private minimax(baseUrl: string, apiKey: string, model: string, maxTokens: number, api: string): Resolved {
    if (api.trim().toLowerCase() === 'openai') {
      return { adapter: this.openAi, label: `${model} (stream openai)`, baseUrl, apiKey, model, maxTokens };
    }
    const root = `${baseUrl.replace(/\/v1$/, '')}/anthropic`;
    return { adapter: this.minimaxAnthropic, label: `${model} (stream anthropic)`, baseUrl: root, apiKey, model, maxTokens };
  }
}

/** C73: la temperatura de pci acotada a 0–1; MiniMax rechaza 0 (rango (0, 1]). */
export function voiceTemperature(value: number, label: string): number {
  const t = Math.min(1, Math.max(0, value));
  return t === 0 && /minimax/i.test(label) ? 0.01 : t;
}
