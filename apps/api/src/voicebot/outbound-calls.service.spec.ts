import { CallSessionResult, CallSessionService } from '../calls/call-session.service';
import { PhoneRotationService } from '../calls/phone-rotation.service';
import { fakeConfig } from '../config/testing';
import { SipService } from '../sip/sip.service';
import { IncomingCallsService } from './incoming-calls.service';
import { BrokerMessage, GlobalbotBrokerService } from './globalbot/globalbot-broker.service';
import { OutboundCallsService } from './outbound-calls.service';

/** Salientes de pci (contrato §6, C63), sin flujo: CallSessionService tal cual, resultado a globalvoice.events. */

const sessionResult = (overrides: Partial<CallSessionResult> = {}): CallSessionResult => ({
  outcome: 'digit',
  answered: true,
  digit: '1',
  to: '1155550000',
  toIndex: 0,
  toCount: 2,
  round: 1,
  maxRounds: 3,
  lastAttempt: true,
  room: 'out-a',
  durationMs: 1000,
  finishedAt: '2026-10-25T15:00:00.000Z',
  ...overrides,
});

function build(env: Record<string, string> = {}) {
  const published: { queue: string; message: BrokerMessage }[] = [];
  const broker = {
    publish: jest.fn((queue: string, message: BrokerMessage) => (published.push({ queue, message }), true)),
  };
  let finish: (result: CallSessionResult) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const sessions = {
    run: jest.fn(() => new Promise<CallSessionResult>((resolve, reject) => ((finish = resolve), (fail = reject)))),
    hangup: jest.fn(async () => ({ room: 'out-a', hungUp: ['sip_1'] })),
  };
  let answer: (result: { answered: boolean; room: string; identity: string; reason?: string }) => void = () => undefined;
  const sip = {
    dial: jest.fn(
      (_to: string, _identity: string, _room: string) =>
        new Promise<{ answered: boolean; room: string; identity: string; reason?: string }>((resolve) => (answer = resolve)),
    ),
  };
  let room = true;
  const adopted = new Set<string>();
  const calls = {
    reserveOutbound: jest.fn((_callId: string) => room),
    releaseOutbound: jest.fn(),
    adoptOutbound: jest.fn(async (callId: string, _number: string, _identity: string) => void adopted.add(callId)),
    has: jest.fn((callId: string) => adopted.has(callId)),
    hangup: jest.fn(async (callId: string) => adopted.delete(callId)),
  };
  const service = new OutboundCallsService(
    sessions as unknown as CallSessionService,
    new PhoneRotationService(),
    broker as unknown as GlobalbotBrokerService,
    sip as unknown as SipService,
    calls as unknown as IncomingCallsService,
    fakeConfig(env),
  );
  return {
    service,
    sessions,
    sip,
    calls,
    published,
    noRoom: () => (room = false),
    finish: (r: CallSessionResult) => finish(r),
    fail: (e: Error) => fail(e),
    answer: (answered: boolean, reason?: string) => answer({ answered, room: 'out-a', identity: 'sip-out-a', ...(reason ? { reason } : {}) }),
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('OutboundCallsService: call.outbound sin flujo (§6)', () => {
  it('responde el callId antes de discar y corre CallSessionService en el room out-…, sin el webhook de n8n', async () => {
    const t = build();
    const reply = t.service.start({ callId: 'out-a', to: ['1155550000', '1155550001'], audioUrl: 'http://x/a.mp3', digits: ['1', '2'], maxRounds: 3, rotationKey: 'campaña', resetRotation: true });

    expect(reply).toEqual({ callId: 'out-a' });
    expect(t.sessions.run).toHaveBeenCalledWith({
      to: '1155550000,1155550001',
      room: 'out-a',
      audioUrl: 'http://x/a.mp3',
      digits: ['1', '2'],
      maxRounds: 3,
      rotationKey: 'campaña',
      resetRotation: true,
      callbackUrl: '',
    });
    expect(t.published).toHaveLength(0); // todavía no terminó
  });

  it('al terminar publica call.outbound.result en globalvoice.events con lo de CallSessionService', async () => {
    const t = build();
    t.service.start({ callId: 'out-a', to: ['1155550000'] });
    t.finish(sessionResult());
    await flush();

    expect(t.published).toHaveLength(1);
    expect(t.published[0].queue).toBe('globalvoice.events');
    expect(t.published[0].message).toMatchObject({
      pattern: 'call.outbound.result',
      data: { v: 2, callId: 'out-a', outcome: 'digit', answered: true, digit: '1', to: '1155550000', round: 1, maxRounds: 3, lastAttempt: true },
    });
  });

  it('si CallSessionService falla (sin audio, sin trunk), publica no-answer con el error', async () => {
    const t = build();
    t.service.start({ callId: 'out-a', to: ['1155550000'] });
    t.fail(new Error('Falta el audio'));
    await flush();
    expect(t.published[0].message.data).toMatchObject({ callId: 'out-a', outcome: 'no-answer', answered: false, error: 'Falta el audio' });
  });

  it('genera el callId si no viene; valida to y callId; rechaza un callId en curso', () => {
    const t = build();
    expect(t.service.start({ to: ['1'] })).toEqual({ callId: expect.stringMatching(/^out-[0-9a-f-]{36}$/) });
    expect(t.service.start({ to: [] })).toEqual({ error: 'invalid_to' });
    expect(t.service.start({ callId: 'int-201_x', to: ['1'] })).toEqual({ error: 'invalid_call_id' });
    t.service.start({ callId: 'out-b', to: ['1'] });
    expect(t.service.start({ callId: 'out-b', to: ['1'] })).toEqual({ error: 'call_in_progress' });
  });

  it('call.hangup: corta en el room de la saliente; con resetRotation, la rotación de esa saliente', async () => {
    const t = build();
    t.service.start({ callId: 'out-a', to: ['1155550001', '1155550000'] });

    await expect(t.service.hangup('out-a', true)).resolves.toBe(true);
    expect(t.sessions.hangup).toHaveBeenCalledWith('out-a', undefined, { rotationKey: '1155550001,1155550000' });
    await expect(t.service.hangup('out-nada')).resolves.toBe(false);
  });

  it('con flowId en curso, el mismo callId también está ocupado', () => {
    const t = build();
    t.service.start({ callId: 'out-f', to: ['1'], flowId: 'flow-1' });
    expect(t.service.start({ callId: 'out-f', to: ['1'] })).toEqual({ error: 'call_in_progress' });
  });

  it('terminada la saliente, el callId queda libre', async () => {
    const t = build();
    t.service.start({ callId: 'out-a', to: ['1'] });
    t.finish(sessionResult());
    await flush();
    await expect(t.service.hangup('out-a')).resolves.toBe(false);
    expect(t.service.start({ callId: 'out-a', to: ['1'] })).toEqual({ callId: 'out-a' });
  });
});

describe('OutboundCallsService: call.outbound con flujo (§6, C63)', () => {
  it('atienden: reserva lugar, disca el número de la rotación en out-…, publica answered y la pasa a IncomingCalls', async () => {
    const t = build();
    expect(t.service.start({ callId: 'out-a', to: ['1155550001', '1155550002'], flowId: 'flow-1', maxRounds: 2 })).toEqual({ callId: 'out-a' });
    await flush();
    expect(t.calls.reserveOutbound).toHaveBeenCalledWith('out-a');
    expect(t.sip.dial).toHaveBeenCalledWith('1155550001', 'sip-out-a', 'out-a');

    t.answer(true);
    await flush();
    expect(t.published[0].message.data).toMatchObject({ callId: 'out-a', outcome: 'answered', answered: true, digit: null, to: '1155550001', round: 1, maxRounds: 2, lastAttempt: false });
    expect(t.calls.adoptOutbound).toHaveBeenCalledWith('out-a', '1155550001', 'sip-out-a');
    expect(t.calls.releaseOutbound).not.toHaveBeenCalled();
    expect(t.sessions.run).not.toHaveBeenCalled();
  });

  it('sin lugar (tope C46): busy sin discar y sin avanzar la rotación', async () => {
    const t = build();
    t.noRoom();
    t.service.start({ callId: 'out-a', to: ['1155550001', '1155550002'], flowId: 'flow-1' });
    await flush();
    expect(t.published[0].message.data).toMatchObject({ callId: 'out-a', outcome: 'busy', answered: false });
    expect(t.sip.dial).not.toHaveBeenCalled();

    // La rotación no se movió: el próximo intento disca el primero.
    const u = build();
    u.service.start({ callId: 'out-b', to: ['1155550001', '1155550002'], flowId: 'flow-1' });
    await flush();
    expect(u.sip.dial).toHaveBeenCalledWith('1155550001', 'sip-out-b', 'out-b');
  });

  it('no atienden: no-answer con el motivo y libera el lugar', async () => {
    const t = build();
    t.service.start({ callId: 'out-a', to: ['1155550001'], flowId: 'flow-1' });
    await flush();
    t.answer(false, 'SIP 486 busy here');
    await flush();
    expect(t.published[0].message.data).toMatchObject({ outcome: 'no-answer', answered: false, to: '1155550001', error: 'SIP 486 busy here' });
    expect(t.calls.releaseOutbound).toHaveBeenCalledWith('out-a');
    expect(t.calls.adoptOutbound).not.toHaveBeenCalled();
  });

  it('agotadas las rondas: exhausted sin discar', async () => {
    const t = build();
    t.service.start({ callId: 'out-a', to: ['1155550001'], flowId: 'flow-1', maxRounds: 1, rotationKey: 'k' });
    await flush();
    t.answer(false);
    await flush();
    t.service.start({ callId: 'out-b', to: ['1155550001'], flowId: 'flow-1', maxRounds: 1, rotationKey: 'k' });
    await flush();
    expect(t.published[1].message.data).toMatchObject({ callId: 'out-b', outcome: 'exhausted', answered: false, lastAttempt: true });
    expect(t.sip.dial).toHaveBeenCalledTimes(1);
  });

  it('call.hangup de una atendida: la corta IncomingCalls (call.ended bot_hangup)', async () => {
    const t = build();
    t.service.start({ callId: 'out-a', to: ['1155550001'], flowId: 'flow-1' });
    await flush();
    t.answer(true);
    await flush();
    await expect(t.service.hangup('out-a')).resolves.toBe(true);
    expect(t.calls.hangup).toHaveBeenCalledWith('out-a');
  });

  it('call.hangup mientras suena: si igual atienden, no entra al flujo y sale no-answer', async () => {
    const t = build();
    t.service.start({ callId: 'out-a', to: ['1155550001'], flowId: 'flow-1' });
    await flush();
    await expect(t.service.hangup('out-a')).resolves.toBe(true);
    expect(t.sessions.hangup).toHaveBeenCalledWith('out-a');
    t.answer(true);
    await flush();
    expect(t.calls.adoptOutbound).not.toHaveBeenCalled();
    expect(t.published[0].message.data).toMatchObject({ outcome: 'no-answer' });
    expect(t.calls.releaseOutbound).toHaveBeenCalledWith('out-a');
  });
});
