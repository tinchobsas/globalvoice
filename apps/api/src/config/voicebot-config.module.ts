import { Global, Module } from '@nestjs/common';
import { GlobalbotConfigSync } from './globalbot-config.sync';
import { VoicebotConfig } from './voicebot-config';

/** VoicebotConfig para toda la app: el `.env` y, si hay GLOBALBOT_URL, la config de pci encima. */
@Global()
@Module({
  providers: [VoicebotConfig, GlobalbotConfigSync],
  exports: [VoicebotConfig],
})
export class VoicebotConfigModule {}
