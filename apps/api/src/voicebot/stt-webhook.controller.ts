import { BadRequestException, Body, Controller, HttpCode, NotFoundException, Post, Query, UseGuards } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { isSpeechSignalEvent, isTranscriptEvent } from './transcript-event';
import { ConversationService } from './conversation.service';
import { SttJwtGuard } from './stt-jwt.guard';
import { ActiveCallsService } from './active-calls.service';

/**
 * Recibe el sink HTTP del stt-service (../stt/docs/HTTP_SINK.md): un TranscriptEvent por
 * POST, firmado con JWT HS256. Solo con GLOBALVOICE_SOURCE=http; el default es RabbitMQ
 * (VoicebotQueueConsumer).
 *
 * El evento no dice de qué llamada viene: va en la URL de cada job del STT como
 * `?room=<callKey>` (contrato §4). Lo que no es de una llamada activa (ActiveCallsService) se
 * descarta con 204: el STT no tiene que reintentarlo.
 */
@Controller('stt')
export class SttWebhookController {
  constructor(
    private readonly config: VoicebotConfig,
    private readonly conversation: ConversationService,
    private readonly calls: ActiveCallsService,
  ) {}

  /**
   * Responde 204 apenas valida: la respuesta del LLM se reproduce en segundo plano.
   * Los errores de payload son 400 (el STT no los reintenta).
   */
  @Post('transcripts')
  @HttpCode(204)
  @UseGuards(SttJwtGuard)
  receive(@Body() body: unknown, @Query('room') room?: string): void {
    if (!this.enabled) throw new NotFoundException('GLOBALVOICE_ENABLED=false: el voicebot está apagado');
    // Una sola entrada: si el voicebot lee de RabbitMQ, un POST acá duplicaría cada turno.
    if (this.source !== 'http') {
      throw new NotFoundException('GLOBALVOICE_SOURCE=amqp: el voicebot lee de RabbitMQ, sacá "http" de STT_SINK');
    }
    if (!isSpeechSignalEvent(body) && !isTranscriptEvent(body)) {
      throw new BadRequestException(
        'El body no es un TranscriptEvent {text, start, end, language, timestamp} ni una señal {type: speech_started|speech_ended}',
      );
    }
    const route = room?.trim() ? this.calls.route(room.trim()) : undefined;
    if (!route) return;
    if (isSpeechSignalEvent(body)) {
      this.conversation.speechSignal(route, body.type);
      return;
    }
    this.conversation.enqueue(route, body);
  }

  private get enabled(): boolean {
    const value = this.config.get<string>('GLOBALVOICE_ENABLED', 'false').trim().toLowerCase();
    return ['true', '1', 'yes', 'on'].includes(value);
  }

  private get source(): string {
    return this.config.get<string>('GLOBALVOICE_SOURCE', 'amqp').trim().toLowerCase();
  }
}
