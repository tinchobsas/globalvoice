import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnv } from './config/env.validation';
import { VoicebotConfigModule } from './config/voicebot-config.module';
import { CallsModule } from './calls/calls.module';
import { LiveKitModule } from './livekit/livekit.module';
import { SipModule } from './sip/sip.module';
import { VoicebotModule } from './voicebot/voicebot.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
    }),
    VoicebotConfigModule,
    LiveKitModule,
    SipModule,
    CallsModule,
    VoicebotModule,
  ],
})
export class AppModule {}
