import { Global, Module } from '@nestjs/common';
import { PciConfigSync } from './pci-config.sync';
import { VoicebotConfig } from './voicebot-config';

/** VoicebotConfig para toda la app: el `.env` y, si hay PCI_URL, la config de pci encima. */
@Global()
@Module({
  providers: [VoicebotConfig, PciConfigSync],
  exports: [VoicebotConfig],
})
export class VoicebotConfigModule {}
