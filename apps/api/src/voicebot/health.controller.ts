import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiTokenGuard } from '../auth/api-token';
import { Health, HealthService } from './health.service';

export type { Health } from './health.service';

/**
 * Estado del voicebot, con los mismos campos que `health.check` (contrato §6). Pide el token del
 * voicebot (§2): Bearer GLOBALVOICE_API_TOKEN.
 */
@Controller('health')
@UseGuards(ApiTokenGuard)
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  check(): Promise<Health> {
    return this.health.check();
  }
}
