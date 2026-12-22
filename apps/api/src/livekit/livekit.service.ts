import { Injectable } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { AccessToken, AgentDispatchClient, RoomServiceClient, SipClient } from 'livekit-server-sdk';

@Injectable()
export class LiveKitService {
  private roomServiceClient?: { key: string; client: RoomServiceClient };
  private agentDispatchClient?: { key: string; client: AgentDispatchClient };
  private sipClient?: { key: string; client: SipClient };

  constructor(private readonly config: VoicebotConfig) {}

  /** Cliente de administración del room (listar y echar participantes). Se rearma si cambian las credenciales. */
  get rooms(): RoomServiceClient {
    const [url, apiKey, secret] = this.credentials();
    const key = `${url}|${apiKey}|${secret}`;
    if (this.roomServiceClient?.key !== key) this.roomServiceClient = { key, client: new RoomServiceClient(url, apiKey, secret) };
    return this.roomServiceClient.client;
  }

  /** Despacho explícito de agentes (contrato §4, C20): el worker del stt entra solo a donde se lo manda. */
  get dispatch(): AgentDispatchClient {
    const [url, apiKey, secret] = this.credentials();
    const key = `${url}|${apiKey}|${secret}`;
    if (this.agentDispatchClient?.key !== key) this.agentDispatchClient = { key, client: new AgentDispatchClient(url, apiKey, secret) };
    return this.agentDispatchClient.client;
  }

  /** SIP de una llamada en curso (transferir con REFER). Los trunks y reglas los maneja SipService. */
  get sip(): SipClient {
    const [url, apiKey, secret] = this.credentials();
    const key = `${url}|${apiKey}|${secret}`;
    if (this.sipClient?.key !== key) this.sipClient = { key, client: new SipClient(url, apiKey, secret) };
    return this.sipClient.client;
  }

  /** URL, API key y secret de LiveKit, tal como están ahora (pueden cambiar en caliente desde pci). */
  credentials(): [url: string, apiKey: string, secret: string] {
    return [
      this.url,
      this.config.getOrThrow<string>('LIVEKIT_API_KEY'),
      this.config.getOrThrow<string>('LIVEKIT_API_SECRET'),
    ];
  }

  get url(): string {
    return this.config.getOrThrow<string>('LIVEKIT_URL');
  }

  get room(): string {
    return this.config.getOrThrow<string>('LIVEKIT_ROOM');
  }

  /** Token para el bot de la llamada: publica el prompt y recibe los DTMF del room. */
  async mintBotToken(identity: string, room: string = this.room): Promise<string> {
    const token = new AccessToken(
      this.config.getOrThrow<string>('LIVEKIT_API_KEY'),
      this.config.getOrThrow<string>('LIVEKIT_API_SECRET'),
      { identity, ttl: '1h' },
    );
    token.addGrant({
      room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });
    return token.toJwt();
  }
}
