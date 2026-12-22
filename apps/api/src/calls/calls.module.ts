import { Module } from '@nestjs/common';
import { LiveKitModule } from '../livekit/livekit.module';
import { SipModule } from '../sip/sip.module';
import { AudioLoaderService } from './audio-loader.service';
import { CallSessionService } from './call-session.service';
import { CallsController } from './calls.controller';
import { PhoneRotationService } from './phone-rotation.service';

@Module({
  imports: [LiveKitModule, SipModule],
  controllers: [CallsController],
  providers: [AudioLoaderService, CallSessionService, PhoneRotationService],
  exports: [AudioLoaderService, CallSessionService, PhoneRotationService],
})
export class CallsModule {}
