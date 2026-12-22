import { createHmac, timingSafeEqual } from 'node:crypto';
import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';

interface SttClaims {
  iss?: string;
  aud?: string | string[];
  iat?: number;
  nbf?: number;
  exp?: number;
  jti?: string;
}

/**
 * Valida el JWT que firma el sink HTTP del stt-service (ver ../stt/docs/HTTP_SINK.md §3):
 * HS256 con STT_HTTP_JWT_SECRET, `iss`, `aud` opcional, `exp` de 60 s y `jti` único.
 *
 * Solo se acepta HS256: un token con `alg: none` u otro algoritmo se rechaza antes de
 * mirar la firma. Un `jti` repetido también (anti-replay): el STT firma un token por request.
 *
 * Todo rechazo es 401, y el STT no reintenta los 4xx.
 */
@Injectable()
export class SttJwtGuard implements CanActivate {
  private readonly logger = new Logger(SttJwtGuard.name);
  /** jti ya vistos → epoch ms en que vence su token. Se purga en cada request. */
  private readonly seen = new Map<string, number>();

  constructor(private readonly config: VoicebotConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{ headers: { authorization?: string } }>();
    try {
      this.verify(request.headers.authorization);
      return true;
    } catch (error) {
      const reason = (error as Error).message;
      this.logger.warn(`POST del STT rechazado: ${reason}`);
      throw new UnauthorizedException(reason);
    }
  }

  /** Lanza con el motivo si el token no vale. Público para los tests. */
  verify(authorization: string | undefined, now = Date.now()): SttClaims {
    const secret = this.config.get<string>('STT_HTTP_JWT_SECRET');
    if (!secret) throw new Error('STT_HTTP_JWT_SECRET no está configurado en la API');

    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (!token) throw new Error('Falta el header Authorization: Bearer <jwt>');

    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('JWT mal formado');
    const [encodedHeader, encodedPayload, signature] = parts;

    const header = this.decodeJson<{ alg?: string }>(encodedHeader);
    if (header.alg !== 'HS256') throw new Error(`Algoritmo no permitido: ${header.alg ?? '(ninguno)'}`);

    const expected = createHmac('sha256', secret).update(`${encodedHeader}.${encodedPayload}`).digest();
    const received = Buffer.from(signature, 'base64url');
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      throw new Error('Firma inválida');
    }

    const claims = this.decodeJson<SttClaims>(encodedPayload);
    const leewayMs = Number(this.config.get<string>('STT_HTTP_JWT_LEEWAY_S', '10')) * 1000;

    if (typeof claims.exp !== 'number') throw new Error('Falta exp');
    if (now > claims.exp * 1000 + leewayMs) throw new Error('Token vencido');
    if (typeof claims.nbf === 'number' && now < claims.nbf * 1000 - leewayMs) throw new Error('Token todavía no válido');
    if (typeof claims.iat === 'number' && now < claims.iat * 1000 - leewayMs) throw new Error('iat en el futuro');

    const issuer = this.config.get<string>('STT_HTTP_JWT_ISSUER', 'stt-service');
    if (claims.iss !== issuer) throw new Error(`Issuer inesperado: ${claims.iss ?? '(ninguno)'}`);

    const audience = this.config.get<string>('STT_HTTP_JWT_AUDIENCE');
    if (audience) {
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!audiences.includes(audience)) throw new Error(`Audience inesperada: ${String(claims.aud ?? '(ninguna)')}`);
    }

    this.checkReplay(claims, now, leewayMs);
    return claims;
  }

  private checkReplay(claims: SttClaims, now: number, leewayMs: number): void {
    for (const [jti, expiresAt] of this.seen) {
      if (expiresAt < now) this.seen.delete(jti);
    }
    if (!claims.jti) throw new Error('Falta jti');
    if (this.seen.has(claims.jti)) throw new Error(`jti repetido (replay): ${claims.jti}`);
    this.seen.set(claims.jti, (claims.exp as number) * 1000 + leewayMs);
  }

  private decodeJson<T>(segment: string): T {
    try {
      return JSON.parse(Buffer.from(segment, 'base64url').toString('utf-8')) as T;
    } catch {
      throw new Error('JWT mal formado');
    }
  }
}
