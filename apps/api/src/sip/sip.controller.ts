import { BadRequestException, Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ApiTokenGuard } from '../auth/api-token';
import { SipService } from './sip.service';

/** Todo detrás del token del voicebot (contrato §2, C43). */
@Controller('sip')
@UseGuards(ApiTokenGuard)
export class SipController {
  constructor(private readonly sip: SipService) {}

  @Get('trunks')
  async trunks() {
    const trunks = await this.sip.listOutboundTrunks();
    return trunks.map(({ sipTrunkId, name, address, numbers, transport }) => ({
      sipTrunkId,
      name,
      address,
      numbers,
      transport,
    }));
  }

  /** Provisiona el trunk saliente a partir de las SIP_TRUNK_* del .env (idempotente). */
  @Post('trunks')
  async provision() {
    const { sipTrunkId, name, address, numbers } = await this.sip.ensureOutboundTrunk();
    return { sipTrunkId, name, address, numbers };
  }

  @Get('inbound')
  async inbound() {
    const { trunks, rules } = await this.sip.listInbound();
    return {
      trunks: trunks.map(({ sipTrunkId, name, numbers, allowedAddresses }) => ({ sipTrunkId, name, numbers, allowedAddresses })),
      rules: rules.map(({ sipDispatchRuleId, name, trunkIds, rule }) => ({ sipDispatchRuleId, name, trunkIds, rule: rule?.rule })),
    };
  }

  /**
   * Provisiona el trunk entrante y la regla `callee` con los internos habilitados (idempotente).
   * Con pci se hace solo; sirve para el modo local, con SIP_INBOUND_NUMBERS.
   */
  @Post('inbound')
  async provisionInbound() {
    const { trunk, rule, extensions } = await this.sip.ensureInbound();
    return {
      extensions,
      trunk: trunk && { sipTrunkId: trunk.sipTrunkId, name: trunk.name, numbers: trunk.numbers, allowedAddresses: trunk.allowedAddresses },
      rule: rule ? { sipDispatchRuleId: rule.sipDispatchRuleId, name: rule.name, rule: rule.rule?.rule } : null,
    };
  }

  /** Disca y devuelve si atendieron dentro del ring timeout. */
  @Post('dial')
  async dial(@Body('to') to?: string, @Body('identity') identity?: string) {
    if (!to?.trim()) throw new BadRequestException('Falta "to": el número a discar');
    return this.sip.dial(to.trim(), identity?.trim() || undefined);
  }
}
