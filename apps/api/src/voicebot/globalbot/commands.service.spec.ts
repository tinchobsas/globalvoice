import { SipService } from '../../sip/sip.service';
import { HealthService } from '../health.service';
import { OutboundCallsService } from '../outbound-calls.service';
import { BrokerMessage, CommandHandler, GlobalbotBrokerService } from './globalbot-broker.service';
import { CommandsService } from './commands.service';

/** globalvoice.commands (contrato §6): cada comando llega al servicio que corresponde y se responde por RPC. */

function build() {
  let handler: CommandHandler | undefined;
  const broker = {
    onCommand: jest.fn((fn: CommandHandler) => (handler = fn)),
    reply: jest.fn((_request: BrokerMessage, _data: Record<string, unknown>) => true),
  };
  const outbound = {
    start: jest.fn(() => ({ callId: 'out-a' })),
    hangup: jest.fn(async () => true),
  };
  const sip = {
    ensureInbound: jest.fn(async () => ({ trunk: { sipTrunkId: 'ST_in' }, rule: { sipDispatchRuleId: 'SDR_1' }, extensions: 2 })),
    ensureOutboundTrunk: jest.fn(async () => ({ sipTrunkId: 'ST_out' })),
  };
  const health = { check: jest.fn(async () => ({ ok: true, livekit: true, rabbitmq: true, minimax: true, configVersion: 7, activeCalls: 1 })) };
  const service = new CommandsService(
    broker as unknown as GlobalbotBrokerService,
    outbound as unknown as OutboundCallsService,
    sip as unknown as SipService,
    health as unknown as HealthService,
  );
  service.onModuleInit();
  const send = async (pattern: string, data: Record<string, unknown> = {}) => {
    const message: BrokerMessage = { pattern, correlationId: 'k', replyTo: 'pci.rpc.reply', timestamp: '', data: { v: 1, ...data } };
    await handler!(message);
    return broker.reply.mock.calls.at(-1)![1];
  };
  return { service, broker, outbound, sip, health, send };
}

describe('CommandsService (§6)', () => {
  it('call.outbound → OutboundCallsService.start y responde {callId}', async () => {
    const t = build();
    expect(await t.send('call.outbound', { callId: 'out-a', to: ['1'] })).toEqual({ callId: 'out-a' });
    expect(t.outbound.start).toHaveBeenCalledWith(expect.objectContaining({ callId: 'out-a', to: ['1'] }));
  });

  it('call.hangup → {ok}, con resetRotation', async () => {
    const t = build();
    expect(await t.send('call.hangup', { callId: 'out-a', resetRotation: true })).toEqual({ ok: true });
    expect(t.outbound.hangup).toHaveBeenCalledWith('out-a', true);
  });

  it('sip.provision → {trunks, rules} con los ids', async () => {
    const t = build();
    expect(await t.send('sip.provision')).toEqual({ trunks: ['ST_out', 'ST_in'], rules: ['SDR_1'] });
  });

  it('health.check → los campos de /health', async () => {
    const t = build();
    expect(await t.send('health.check')).toEqual({ ok: true, livekit: true, rabbitmq: true, minimax: true, configVersion: 7, activeCalls: 1 });
  });

  it('un comando desconocido o que falla responde {error}', async () => {
    const t = build();
    expect(await t.send('call.transfer')).toEqual({ error: 'unknown_command' });
    t.sip.ensureInbound.mockRejectedValueOnce(new Error('LiveKit caído'));
    expect(await t.send('sip.provision')).toEqual({ error: 'LiveKit caído' });
  });
});
