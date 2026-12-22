import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { SipService } from '../../sip/sip.service';
import { HealthService } from '../health.service';
import { OutboundCallsService, OutboundCommand } from '../outbound-calls.service';
import { BrokerMessage, GlobalbotBrokerService } from './globalbot-broker.service';

/**
 * Comandos de pci por `globalvoice.commands` (contrato §6, C63): `call.outbound`, `call.hangup`,
 * `sip.provision` y `health.check`. Si el comando trae `replyTo`, la respuesta va por RPC como
 * `globalvoice.turn`; un error se responde como `{error}`.
 */
@Injectable()
export class CommandsService implements OnModuleInit {
  private readonly logger = new Logger(CommandsService.name);

  constructor(
    private readonly broker: GlobalbotBrokerService,
    private readonly outbound: OutboundCallsService,
    private readonly sip: SipService,
    private readonly health: HealthService,
  ) {}

  onModuleInit(): void {
    this.broker.onCommand((message) => this.handle(message));
  }

  async handle(message: BrokerMessage): Promise<void> {
    const data = message.data as Record<string, unknown>;
    let reply: Record<string, unknown>;
    try {
      reply = await this.run(message.pattern, data);
    } catch (error) {
      this.logger.error(`${message.pattern} falló: ${(error as Error).message}`);
      reply = { error: (error as Error).message };
    }
    this.broker.reply(message, reply);
  }

  private async run(pattern: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (pattern) {
      case 'call.outbound':
        return this.outbound.start(data as unknown as OutboundCommand);
      case 'call.hangup': {
        const callId = typeof data.callId === 'string' ? data.callId : '';
        return { ok: await this.outbound.hangup(callId, data.resetRotation === true) };
      }
      case 'sip.provision': {
        const inbound = await this.sip.ensureInbound();
        const outbound = await this.sip.ensureOutboundTrunk();
        const trunks = [outbound.sipTrunkId, inbound.trunk?.sipTrunkId].filter((id): id is string => Boolean(id));
        const rules = inbound.rule ? [inbound.rule.sipDispatchRuleId] : [];
        this.logger.log(`sip.provision: ${trunks.length} trunk(s), ${rules.length} regla(s)`);
        return { trunks, rules };
      }
      case 'health.check':
        return { ...(await this.health.check()) };
      default:
        this.logger.warn(`Comando desconocido: ${pattern}`);
        return { error: 'unknown_command' };
    }
  }
}
