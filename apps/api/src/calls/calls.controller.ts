import { BadRequestException, Body, Controller, HttpCode, Logger, Post } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { CallSessionService } from './call-session.service';

interface CallRequest {
  /** Un número, o varios separados por comas para rotar en cada pasada. */
  to?: string;
  rotationKey?: string;
  /** Vueltas a la lista antes de frenar. Default: CALL_MAX_ROUNDS (3). */
  maxRounds?: number;
  /** true: reinicia la rotación antes de discar (arranque de campaña). */
  resetRotation?: boolean;
  audioPath?: string;
  audioUrl?: string;
  digits?: string[];
  digitTimeoutMs?: number;
  room?: string;
  /** URL a la que POSTear el resultado al terminar. Default: CALL_CALLBACK_URL. */
  callbackUrl?: string;
  /** true: responde al toque y el resultado llega solo por callback. */
  async?: boolean;
}

interface HangupRequest {
  room?: string;
  identity?: string;
  /** true: fin de evento, las rondas de la lista vuelven a cero. n8n lo manda como "true". */
  resetRotation?: boolean | string;
  /** La lista que se discó, para saber qué rotación reiniciar. */
  to?: string;
  rotationKey?: string;
}

interface SayRequest {
  audioUrl?: string;
  audioPath?: string;
  room?: string;
  /** true: después de reproducir espera la tecla, como en una llamada. */
  waitForDigit?: boolean;
  digits?: string[];
  digitTimeoutMs?: number;
  callbackUrl?: string;
}

@Controller('calls')
export class CallsController {
  private readonly logger = new Logger(CallsController.name);

  constructor(
    private readonly calls: CallSessionService,
    private readonly config: VoicebotConfig,
  ) {}

  /**
   * Disca, reproduce el audio y resuelve por la tecla marcada.
   *
   * Por defecto responde cuando la llamada termina, con el resultado completo.
   * Con `async: true` responde al instante y el resultado viaja por el callback:
   * es lo que conviene para campañas y para el nodo Wait de n8n.
   */
  @Post()
  @HttpCode(200)
  async call(@Body() body: CallRequest) {
    if (!body.to?.trim()) throw new BadRequestException('Falta "to": el número a discar (o varios separados por comas)');
    const options = { ...body, to: body.to.trim() };

    if (!body.async) return this.calls.run(options);

    const callbackUrl = body.callbackUrl ?? this.config.get<string>('CALL_CALLBACK_URL');
    if (!callbackUrl) {
      throw new BadRequestException(
        'En modo async hace falta callbackUrl (o CALL_CALLBACK_URL): sin eso el resultado se pierde',
      );
    }

    void this.calls
      .run(options)
      .catch((error: unknown) =>
        this.logger.error(`La llamada a ${options.to} falló: ${(error as Error).message}`),
      );

    return { accepted: true, to: options.to, callbackUrl };
  }

  /**
   * Reproduce un audio en un room, sin discar: para repetirle el mensaje a quien ya
   * está en línea, o para escuchar un audio sin gastar una llamada.
   *
   * Con `waitForDigit: true` además espera la tecla, igual que en una llamada.
   */
  @Post('say')
  @HttpCode(200)
  async say(@Body() body: SayRequest) {
    if (!body.audioUrl?.trim() && !body.audioPath?.trim() && !this.config.get<string>('CALL_AUDIO_URL')) {
      throw new BadRequestException('Falta el audio: pasá audioUrl o audioPath');
    }
    return this.calls.say(body);
  }

  /**
   * Corta la llamada en curso sacando al participante SIP del room.
   * Sin `identity` corta todas las que haya en ese room.
   *
   * Con `resetRotation: true` (y la misma `to` o `rotationKey` del discado) además
   * cierra el evento: el próximo arranca con las rondas en cero.
   */
  @Post('hangup')
  @HttpCode(200)
  async hangup(@Body() body: HangupRequest) {
    const reset = body.resetRotation === true || body.resetRotation === 'true';
    return this.calls.hangup(
      body.room?.trim(),
      body.identity?.trim(),
      reset ? { to: body.to?.trim() || undefined, rotationKey: body.rotationKey?.trim() || undefined } : undefined,
    );
  }
}
