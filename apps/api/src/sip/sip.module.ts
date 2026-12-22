import { Module } from '@nestjs/common';
import { SipController } from './sip.controller';
import { SipService } from './sip.service';

@Module({
  controllers: [SipController],
  providers: [SipService],
  exports: [SipService],
})
export class SipModule {}
