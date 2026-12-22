import { createHmac } from 'node:crypto';
import { fakeConfig } from '../config/testing';
import { SttJwtGuard } from './stt-jwt.guard';

const SECRET = 'secreto-compartido-de-prueba';
const NOW = 1_790_883_370_000;

function sign(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' }, secret = SECRET) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode(header)}.${encode(payload)}`;
  return `Bearer ${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

/** Mismo payload que arma el sink HTTP del STT: iss, iat, exp = iat + 60, jti. */
function claims(overrides: Record<string, unknown> = {}) {
  const iat = Math.floor(NOW / 1000);
  return { iss: 'stt-service', iat, exp: iat + 60, jti: `jti-${Math.random()}`, ...overrides };
}

function guard(env: Record<string, string> = {}) {
  const values: Record<string, string> = { STT_HTTP_JWT_SECRET: SECRET, ...env };
  const config = fakeConfig(values);
  return new SttJwtGuard(config);
}

describe('SttJwtGuard', () => {
  it('acepta el token que firma el STT', () => {
    expect(guard().verify(sign(claims()), NOW)).toMatchObject({ iss: 'stt-service' });
  });

  it('rechaza sin header, con otra firma o con alg none', () => {
    const g = guard();
    expect(() => g.verify(undefined, NOW)).toThrow(/Authorization/);
    expect(() => g.verify(sign(claims(), undefined, 'otro-secreto'), NOW)).toThrow(/Firma/);
    expect(() => g.verify(sign(claims(), { alg: 'none' }), NOW)).toThrow(/Algoritmo/);
  });

  it('respeta exp con la tolerancia configurada', () => {
    const g = guard({ STT_HTTP_JWT_LEEWAY_S: '10' });
    expect(() => g.verify(sign(claims()), NOW + 65_000)).not.toThrow();
    expect(() => g.verify(sign(claims()), NOW + 75_000)).toThrow(/vencido/);
  });

  it('valida issuer, y audience solo si está configurada', () => {
    expect(() => guard().verify(sign(claims({ iss: 'otro' })), NOW)).toThrow(/Issuer/);
    expect(() => guard().verify(sign(claims({ aud: 'lo-que-sea' })), NOW)).not.toThrow();

    const conAudience = guard({ STT_HTTP_JWT_AUDIENCE: 'voicebot' });
    expect(() => conAudience.verify(sign(claims({ aud: 'voicebot' })), NOW)).not.toThrow();
    expect(() => conAudience.verify(sign(claims()), NOW)).toThrow(/Audience/);
  });

  it('rechaza un jti repetido (replay)', () => {
    const g = guard();
    const token = sign(claims({ jti: 'unico' }));
    g.verify(token, NOW);
    expect(() => g.verify(token, NOW + 1000)).toThrow(/replay/);
  });

  it('falla claro si la API no tiene el secreto', () => {
    expect(() => guard({ STT_HTTP_JWT_SECRET: '' }).verify(sign(claims()), NOW)).toThrow(/STT_HTTP_JWT_SECRET/);
  });
});
