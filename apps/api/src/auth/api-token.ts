import { timingSafeEqual } from 'node:crypto';
import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';

const logger = new Logger('ApiToken');
let warnedOpen = false;

/**
 * ¿Vale este token del voicebot (contrato §2, C22/C43)? Es VOICEBOT_API_TOKEN, solo del `.env`
 * local (uno que venga en los settings de pci no cuenta). Sin VOICEBOT_API_TOKEN: con pci se
 * rechaza todo (falla cerrado); en modo local queda abierto, con un aviso, para el dev sin pci.
 */
export function isApiTokenValid(config: VoicebotConfig, token: unknown): boolean {
  const expected = config.localValue('VOICEBOT_API_TOKEN');
  if (!expected) {
    if (config.pciMode) return false;
    if (!warnedOpen) logger.warn('Sin VOICEBOT_API_TOKEN: /health y /sip/* quedan abiertos (solo en modo local)');
    warnedOpen = true;
    return true;
  }
  if (typeof token !== 'string') return false;
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** `Authorization: Bearer <VOICEBOT_API_TOKEN>`. Solo para los endpoints nuevos: /calls* no lo usan (§6.0). */
@Injectable()
export class ApiTokenGuard implements CanActivate {
  constructor(private readonly config: VoicebotConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const header = context.switchToHttp().getRequest<{ headers: Record<string, string | undefined> }>().headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : undefined;
    if (!isApiTokenValid(this.config, token)) throw new UnauthorizedException();
    return true;
  }
}
