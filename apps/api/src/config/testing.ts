import { ConfigService } from '@nestjs/config';
import { VoicebotConfig } from './voicebot-config';

/**
 * VoicebotConfig para los tests, en modo local sobre un objeto. Lee `env` en cada uso, así un
 * test puede cambiar un valor sobre la marcha.
 */
export function fakeConfig(env: Record<string, string | undefined> = {}): VoicebotConfig {
  return new VoicebotConfig({ get: (key: string) => env[key] } as unknown as ConfigService);
}
