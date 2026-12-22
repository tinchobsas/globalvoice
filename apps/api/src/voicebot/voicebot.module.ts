import { Module } from '@nestjs/common';
import { CallsModule } from '../calls/calls.module';
import { LiveKitModule } from '../livekit/livekit.module';
import { SipModule } from '../sip/sip.module';
import { ActiveCallsService } from './active-calls.service';
import { ConversationService } from './conversation.service';
import { BotVoiceService } from './bot-voice.service';
import { GreetingService } from './greeting.service';
import { HealthController } from './health.controller';
import { HealthService } from './health.service';
import { OutboundCallsService } from './outbound-calls.service';
import { CommandsService } from './globalbot/commands.service';
import { IncomingCallsService } from './incoming-calls.service';
import { VoiceLlmService } from './voice-llm.service';
import { ElevenLabsTtsService } from './elevenlabs-tts.service';
import { MinimaxTtsService } from './minimax-tts.service';
import { PiperTtsService } from './piper-tts.service';
import { PiperSupervisor } from './piper-supervisor.service';
import { TtsService } from './tts.service';
import { RoomSpeakerService } from './room-speaker.service';
import { SttJwtGuard } from './stt-jwt.guard';
import { SttWebhookController } from './stt-webhook.controller';
import { VoicebotQueueConsumer } from './voicebot-queue.consumer';
import { GlobalbotBrokerService } from './globalbot/globalbot-broker.service';
import { VoiceTurnClient } from './globalbot/voice-turn.client';

/** Etapa final: transcripción del STT (RabbitMQ o POST) → LLM (MiniMax) → TTS (MiniMax) → audio en el room. */
@Module({
  imports: [LiveKitModule, CallsModule, SipModule],
  exports: [ActiveCallsService, IncomingCallsService],
  controllers: [SttWebhookController, HealthController],
  providers: [ActiveCallsService, SttJwtGuard, VoiceLlmService, MinimaxTtsService, PiperTtsService, ElevenLabsTtsService, PiperSupervisor, TtsService, RoomSpeakerService, ConversationService, VoicebotQueueConsumer, GreetingService, BotVoiceService, IncomingCallsService, GlobalbotBrokerService, VoiceTurnClient, HealthService, OutboundCallsService, CommandsService],
})
export class VoicebotModule {}
