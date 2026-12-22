import { BadGatewayException, BadRequestException, HttpException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigChange, EXTENSIONS_KEY, VoicebotConfig } from '../config/voicebot-config';
import { SIPDispatchRuleInfo, SIPInboundTrunkInfo, SIPOutboundTrunkInfo, SipClient, SipOutboundTrunkUpdateOptions } from 'livekit-server-sdk';
import { ListUpdate, SIPDispatchRule, SIPDispatchRuleCallee, SIPTransport } from '@livekit/protocol'; // el SDK no re-exporta estos tipos

const TRANSPORTS: Record<string, SIPTransport> = {
  auto: SIPTransport.SIP_TRANSPORT_AUTO,
  udp: SIPTransport.SIP_TRANSPORT_UDP,
  tcp: SIPTransport.SIP_TRANSPORT_TCP,
  tls: SIPTransport.SIP_TRANSPORT_TLS,
};

/** Clave del cliente fijado por los tests: no se rearma. */
const PINNED = '*';

/** Claves del trunk saliente y del entrante: al cambiar, se actualiza lo que ya existe en LiveKit. */
const OUTBOUND_KEYS = ['SIP_TRUNK_NAME', 'SIP_TRUNK_ADDRESS', 'SIP_TRUNK_NUMBER', 'SIP_TRUNK_USERNAME', 'SIP_TRUNK_PASSWORD', 'SIP_TRUNK_TRANSPORT'];
const INBOUND_KEYS = ['SIP_INBOUND_NAME', 'SIP_INBOUND_NUMBERS', 'SIP_INBOUND_ALLOWED_ADDRESSES', 'SIP_INBOUND_USERNAME', 'SIP_INBOUND_PASSWORD', EXTENSIONS_KEY];

/**
 * Prefijo de los rooms de las llamadas entrantes (contrato §3.5): la regla `callee` arma
 * `int-<número llamado>` más un sufijo al azar. El interno NO se saca de ahí (el formato no está
 * garantizado): sale del atributo `sip.trunkPhoneNumber` del participante SIP.
 */
export const CALL_ROOM_PREFIX = 'int-';

export interface InboundSetup {
  trunk?: SIPInboundTrunkInfo;
  /** Ausente si no hay internos habilitados: sin regla no se atiende nada. */
  rule?: SIPDispatchRuleInfo;
  /** Cuántos internos habilitados atiende el trunk. */
  extensions: number;
}

/** "a, b,,c" → ['a', 'b', 'c'] */
function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Reemplaza la lista entera; vacía la borra (un `set` vacío no se distingue de "sin cambio"). */
function listUpdate(items: string[]): ListUpdate {
  return items.length > 0 ? new ListUpdate({ set: items }) : new ListUpdate({ clear: true });
}

export interface DialResult {
  /** false cuando no atendieron, dio ocupado o el carrier rechazó la llamada. */
  answered: boolean;
  room: string;
  identity: string;
  sipCallId?: string;
  reason?: string;
}

@Injectable()
export class SipService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SipService.name);
  private sipClient?: { key: string; client: SipClient };
  private unwatch: (() => void)[] = [];

  constructor(private readonly config: VoicebotConfig) {}

  /**
   * Cambios de config en caliente (contrato §3.4): el trunk saliente, el entrante y su dispatch
   * rule se actualizan en LiveKit sin cortar llamadas.
   *
   * - Entrante: con pci, el voicebot es dueño del trunk y de la regla `callee` (§3.5): los crea o
   *   actualiza con la primera config y con cada cambio de internos o SIP_INBOUND_*. En modo
   *   local, a mano con POST /sip/inbound.
   * - Saliente: la primera config NUNCA se aplica. Ese trunk lo usa /calls (n8n, congelado) y
   *   puede tener a mano cosas que pci no conoce; solo se toca cuando cambia una SIP_TRUNK_* en pci.
   *   Lo que no existe no se crea acá: lo crea la primera saliente.
   */
  onModuleInit(): void {
    const sync = (keys: string[], apply: (change: ConfigChange) => Promise<void>, onFirst: () => boolean) =>
      this.config.watch(keys, async (change) => {
        if (change.first && !onFirst()) return;
        await apply(change).catch((error: unknown) => this.logger.error(`No se pudo actualizar el SIP en LiveKit: ${(error as Error).message}`));
      });
    this.unwatch = [
      sync(OUTBOUND_KEYS, (change) => this.syncOutbound(change), () => false),
      sync(INBOUND_KEYS, (change) => this.syncInbound(change), () => this.config.globalbotMode),
    ];
  }

  onModuleDestroy(): void {
    for (const unwatch of this.unwatch) unwatch();
  }

  /** Se arma al primer uso y se rearma si cambian las credenciales de LiveKit. */
  private get client(): SipClient {
    if (this.sipClient?.key === PINNED) return this.sipClient.client;
    // El SDK convierte ws:// a http:// solo, así que reusamos LIVEKIT_URL tal cual.
    const url = this.config.getOrThrow<string>('LIVEKIT_URL');
    const apiKey = this.config.getOrThrow<string>('LIVEKIT_API_KEY');
    const secret = this.config.getOrThrow<string>('LIVEKIT_API_SECRET');
    const key = `${url}|${apiKey}|${secret}`;
    if (this.sipClient?.key !== key) this.sipClient = { key, client: new SipClient(url, apiKey, secret) };
    return this.sipClient.client;
  }

  /** Para los tests: fija un cliente que no se rearma. */
  private set client(client: SipClient) {
    this.sipClient = { key: PINNED, client };
  }

  get room(): string {
    return this.config.getOrThrow<string>('LIVEKIT_ROOM');
  }

  listOutboundTrunks(): Promise<SIPOutboundTrunkInfo[]> {
    return this.client.listSipOutboundTrunk();
  }

  /**
   * Idempotente: devuelve el trunk saliente llamado SIP_TRUNK_NAME y lo crea si falta.
   * `address` es el host del carrier (Anura, o la IP de un softphone de la LAN para probar).
   */
  async ensureOutboundTrunk(): Promise<SIPOutboundTrunkInfo> {
    const name = this.config.get<string>('SIP_TRUNK_NAME', 'voicebot-out');
    const existing = (await this.listOutboundTrunks()).find((trunk) => trunk.name === name);
    if (existing) return existing;

    const address = this.config.get<string>('SIP_TRUNK_ADDRESS');
    if (!address) {
      throw new BadRequestException('Falta SIP_TRUNK_ADDRESS: el host SIP del carrier (ver .env.example)');
    }

    // LiveKit rechaza el trunk sin números: es el From/caller ID de las salientes.
    const number = this.config.get<string>('SIP_TRUNK_NUMBER');
    if (!number) {
      throw new BadRequestException(
        'Falta SIP_TRUNK_NUMBER: LiveKit exige al menos un número saliente (el From del trunk). ' +
          'Con un softphone de prueba sirve cualquiera, ej. 1000',
      );
    }

    const transportKey = this.config.get<string>('SIP_TRUNK_TRANSPORT', 'auto').toLowerCase();
    const trunk = await this.client
      .createSipOutboundTrunk(name, address, [number], {
        transport: TRANSPORTS[transportKey] ?? SIPTransport.SIP_TRANSPORT_AUTO,
        authUsername: this.config.get<string>('SIP_TRUNK_USERNAME'),
        authPassword: this.config.get<string>('SIP_TRUNK_PASSWORD'),
      })
      .catch((error: unknown) => {
        throw this.asHttpError(error, 'No se pudo crear el trunk saliente');
      });

    this.logger.log(`Trunk saliente creado: ${trunk.sipTrunkId} (${name} → ${address})`);
    return trunk;
  }

  async listInbound(): Promise<{ trunks: SIPInboundTrunkInfo[]; rules: SIPDispatchRuleInfo[] }> {
    const [trunks, rules] = await Promise.all([this.client.listSipInboundTrunk(), this.client.listSipDispatchRule()]);
    return { trunks, rules };
  }

  /**
   * Deja el trunk entrante y su dispatch rule como dice la config (contrato §3.5, C40), creando o
   * actualizando lo que haga falta. Los dos se llaman SIP_INBOUND_NAME; si el nombre cambió, se
   * buscan por `previousName` y se renombran.
   *
   * - El trunk filtra por número LLAMADO: `numbers` = los internos habilitados.
   * - Además exige IPs de origen (SIP_INBOUND_ALLOWED_ADDRESSES) o usuario y clave: `numbers` no
   *   frena a quien conozca un interno. Sin eso no se crea ni se actualiza nada.
   * - Una sola regla `callee` con `randomize`: cada llamada tiene su propio room `int-…`.
   * - Sin internos habilitados se borra la regla (con `numbers` vacío el trunk aceptaría cualquier
   *   número) y no se atiende nada.
   */
  async ensureInbound(previousName?: string): Promise<InboundSetup> {
    const name = this.config.get<string>('SIP_INBOUND_NAME', 'voicebot-in');
    const lookup = previousName ?? name;
    const numbers = [...new Set(this.config.enabledExtensions.map((extension) => extension.number))];
    const allowedAddresses = list(this.config.get<string>('SIP_INBOUND_ALLOWED_ADDRESSES'));
    const authUsername = this.config.get<string>('SIP_INBOUND_USERNAME', '');
    const authPassword = this.config.get<string>('SIP_INBOUND_PASSWORD', '');
    if (allowedAddresses.length === 0 && !authUsername) {
      throw new BadRequestException(
        'Falta un filtro para el trunk entrante: SIP_INBOUND_ALLOWED_ADDRESSES o SIP_INBOUND_USERNAME/PASSWORD. ' +
          'Sin eso atendería a cualquiera que llegue al 5060 y marque un interno',
      );
    }

    const { trunks, rules } = await this.listInbound();
    let trunk = trunks.find((t) => t.name === lookup);
    let rule: SIPDispatchRuleInfo | undefined = rules.find((r) => r.name === lookup);

    if (numbers.length === 0) {
      if (rule) {
        await this.client.deleteSipDispatchRule(rule.sipDispatchRuleId);
        this.logger.warn(`Sin internos habilitados: dispatch rule ${rule.sipDispatchRuleId} (${lookup}) borrada, no se atiende nada`);
      } else {
        this.logger.warn('Sin internos habilitados: no se atiende nada');
      }
      return { trunk, extensions: 0 };
    }

    if (!trunk) {
      trunk = await this.client.createSipInboundTrunk(name, numbers, { allowedAddresses, authUsername, authPassword }).catch((error: unknown) => {
        throw this.asHttpError(error, 'No se pudo crear el trunk entrante');
      });
      this.logger.log(`Trunk entrante creado: ${trunk.sipTrunkId} (${name}, ${numbers.length} interno(s))`);
    } else {
      trunk = await this.client.updateSipInboundTrunkFields(trunk.sipTrunkId, {
        name,
        numbers: listUpdate(numbers),
        allowedAddresses: listUpdate(allowedAddresses),
        authUsername,
        authPassword,
      });
      this.logger.log(`Trunk entrante actualizado: ${trunk.sipTrunkId} (${name}, ${numbers.length} interno(s))`);
    }

    if (!rule) {
      rule = await this.client
        .createSipDispatchRule({ type: 'callee', roomPrefix: CALL_ROOM_PREFIX, randomize: true }, { name, trunkIds: [trunk.sipTrunkId] })
        .catch((error: unknown) => {
          throw this.asHttpError(error, 'No se pudo crear la dispatch rule');
        });
      this.logger.log(`Dispatch rule creada: ${rule.sipDispatchRuleId} (${name}, callee ${CALL_ROOM_PREFIX}…)`);
    } else {
      // Una regla vieja (p. ej. `direct` a un room fijo) pasa a ser la `callee`.
      rule = await this.client.updateSipDispatchRuleFields(rule.sipDispatchRuleId, {
        name,
        trunkIds: new ListUpdate({ set: [trunk.sipTrunkId] }),
        rule: new SIPDispatchRule({
          rule: { case: 'dispatchRuleCallee', value: new SIPDispatchRuleCallee({ roomPrefix: CALL_ROOM_PREFIX, randomize: true }) },
        }),
      });
      this.logger.log(`Dispatch rule actualizada: ${rule.sipDispatchRuleId} (${name}, callee ${CALL_ROOM_PREFIX}…)`);
    }
    return { trunk, rule, extensions: numbers.length };
  }

  /**
   * Lleva al trunk saliente que ya existe SOLO las SIP_TRUNK_* que cambiaron en pci, sin tocar
   * nada más de lo que LiveKit tiene (headers, metadata, cifrado, otros números…): ese trunk
   * lo usa /calls desde n8n y puede tener cosas cargadas a mano.
   *
   * - Usuario/clave y número van con updateSipOutboundTrunkFields, campo por campo.
   * - SIP_TRUNK_NUMBER se AGREGA a `numbers`, nunca reemplaza: los números que el trunk ya
   *   tenía quedan (sacar uno es a mano). Ojo: el discado no elige número, así que el From
   *   sigue siendo el que LiveKit use hoy (el primero de la lista); agregar no lo cambia.
   * - Address y transport no se pueden cambiar campo por campo: ahí va el trunk entero, tal
   *   como lo devuelve LiveKit, con solo esos campos (y los otros que cambiaron) pisados.
   * - Un valor que queda vacío en pci no borra el address ni el número del trunk (se avisa).
   * - SIP_TRUNK_NAME cambiado no borra ni renombra nada: el trunk viejo queda como está, y si
   *   no hay uno con el nombre nuevo lo crea la primera saliente (ensureOutboundTrunk).
   * - Lo que no existe no se crea acá.
   */
  async syncOutbound(change: ConfigChange): Promise<void> {
    const name = this.config.get<string>('SIP_TRUNK_NAME', 'voicebot-out');
    const previousName = change.previous('SIP_TRUNK_NAME') ?? name;
    if (change.keys.has('SIP_TRUNK_NAME') && previousName !== name) {
      this.logger.log(`SIP_TRUNK_NAME pasó de ${previousName} a ${name}: el trunk ${previousName} queda como está en LiveKit`);
    }

    const existing = (await this.listOutboundTrunks()).find((trunk) => trunk.name === name);
    if (!existing) {
      this.logger.log(`No hay trunk saliente ${name}: se crea con la primera llamada saliente`);
      return;
    }

    const changed = (key: string) => change.keys.has(key);
    const fields: SipOutboundTrunkUpdateOptions = {};
    const touched: string[] = [];

    if (changed('SIP_TRUNK_NUMBER')) {
      const number = this.config.get<string>('SIP_TRUNK_NUMBER');
      if (!number) this.logger.warn(`SIP_TRUNK_NUMBER quedó vacío: el trunk ${name} conserva sus números`);
      else if (!existing.numbers.includes(number)) {
        fields.numbers = new ListUpdate({ add: [number] });
        touched.push('numbers (+1)');
      }
    }
    if (changed('SIP_TRUNK_USERNAME')) {
      fields.authUsername = this.config.get<string>('SIP_TRUNK_USERNAME', '');
      touched.push('authUsername');
    }
    if (changed('SIP_TRUNK_PASSWORD')) {
      fields.authPassword = this.config.get<string>('SIP_TRUNK_PASSWORD', '');
      touched.push('authPassword');
    }

    let address: string | undefined;
    if (changed('SIP_TRUNK_ADDRESS')) {
      address = this.config.get<string>('SIP_TRUNK_ADDRESS');
      if (!address) this.logger.warn(`SIP_TRUNK_ADDRESS quedó vacío: el trunk ${name} conserva su address`);
    }
    const transport = changed('SIP_TRUNK_TRANSPORT')
      ? (TRANSPORTS[this.config.get<string>('SIP_TRUNK_TRANSPORT', 'auto').toLowerCase()] ?? SIPTransport.SIP_TRANSPORT_AUTO)
      : undefined;

    if (address || transport !== undefined) {
      // updateSipOutboundTrunkFields no cambia address ni transport: va el trunk entero.
      if (address) {
        existing.address = address;
        touched.push('address');
      }
      if (transport !== undefined) {
        existing.transport = transport;
        touched.push('transport');
      }
      if (fields.numbers) existing.numbers = [...existing.numbers, ...fields.numbers.add];
      if (fields.authUsername !== undefined) existing.authUsername = fields.authUsername;
      if (fields.authPassword !== undefined) existing.authPassword = fields.authPassword;
      await this.client.updateSipOutboundTrunk(existing.sipTrunkId, existing);
    } else if (touched.length > 0) {
      await this.client.updateSipOutboundTrunkFields(existing.sipTrunkId, fields);
    } else {
      return;
    }
    // Solo nombres de campo: nunca valores (la clave es un secret).
    this.logger.log(`Trunk saliente actualizado: ${existing.sipTrunkId} (${name}): ${touched.join(', ')}`);
  }

  /** Cambiaron los internos o una SIP_INBOUND_*: se re-provisiona sin cortar las llamadas en curso. */
  async syncInbound(change: ConfigChange): Promise<void> {
    // Sin valor anterior, el nombre era el default.
    await this.ensureInbound(change.previous('SIP_INBOUND_NAME') ?? 'voicebot-in');
  }

  /**
   * Disca y espera a que atiendan, con corte de ring a los SIP_RINGING_TIMEOUT segundos.
   * El participante SIP entra al room, así que el stt-service lo transcribe sin config extra.
   * No lanza cuando no atienden: eso es un resultado normal del flujo, no un error.
   */
  async dial(to: string, identity = `sip-${Date.now()}`, room: string = this.room): Promise<DialResult> {
    const trunk = await this.ensureOutboundTrunk();
    const ringingTimeout = Number(this.config.get<string>('SIP_RINGING_TIMEOUT', '30'));

    try {
      const participant = await this.client.createSipParticipant(trunk.sipTrunkId, to, room, {
        participantIdentity: identity,
        participantName: `Llamada ${to}`,
        waitUntilAnswered: true, // resuelve recién cuando descuelgan
        ringingTimeout, // corta el ring a los 30 s
        playDialtone: false,
        timeout: ringingTimeout + 10, // margen sobre el ring para no cortar el request antes
      });

      this.logger.log(`Atendió ${to} — participant ${participant.participantIdentity}, call ${participant.sipCallId}`);
      return {
        answered: true,
        room,
        identity: participant.participantIdentity,
        sipCallId: participant.sipCallId,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Sin respuesta de ${to}: ${reason}`);
      return { answered: false, room, identity, reason };
    }
  }

  /**
   * C71: transferencia por puente. Llama a `to` por el trunk saliente de /calls (el mismo que usa
   * `dial`, sin modificarlo) dentro del room de la llamada, con tono de llamada para el que espera.
   * Resuelve cuando atienden (200 OK); lanza si no atienden en `ringMs`, rechazan o falla el pedido.
   */
  async bridge(to: string, room: string, identity: string, ringMs: number): Promise<void> {
    const trunk = await this.ensureOutboundTrunk();
    const ringingTimeout = Math.max(1, Math.ceil(ringMs / 1000));
    await this.client.createSipParticipant(trunk.sipTrunkId, to, room, {
      participantIdentity: identity,
      participantName: `Transferencia ${to}`,
      waitUntilAnswered: true,
      ringingTimeout,
      playDialtone: true, // el que llama oye que suena mientras tanto
      timeout: ringingTimeout + 10,
    });
  }

  /**
   * Los errores del SDK son objetos Twirp con `status`: sin esto Nest los reporta como
   * "Internal server error" y el motivo real queda solo en el log.
   */
  private asHttpError(error: unknown, context: string): HttpException {
    const status = (error as { status?: number }).status;
    const detail = error instanceof Error ? error.message : String(error);
    return status && status >= 400 && status < 500
      ? new BadRequestException(`${context}: ${detail}`)
      : new BadGatewayException(`${context}: ${detail}`);
  }
}
