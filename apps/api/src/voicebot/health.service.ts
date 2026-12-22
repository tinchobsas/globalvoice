import { Injectable } from '@nestjs/common';
import { VoicebotConfig } from '../config/voicebot-config';
import { LiveKitService } from '../livekit/livekit.service';
import { ActiveCallsService } from './active-calls.service';
import { TtsService } from './tts.service';
import { VoicebotQueueConsumer } from './voicebot-queue.consumer';

/** Tope para la consulta a LiveKit: el chequeo tiene que contestar aunque LiveKit no conteste. */
const LIVEKIT_TIMEOUT_MS = 3000;

export interface Health {
  ok: boolean;
  /** LiveKit contesta (listar rooms). */
  livekit: boolean;
  /** Consumiendo transcripciones de RabbitMQ; null si no se usa (voicebot apagado o entrada http). */
  rabbitmq: boolean | null;
  /** La key de MiniMax está cargada. No se le pega a MiniMax: cada consulta cuesta. */
  minimax: boolean;
  /** El servidor de Piper contesta; null si el proveedor de TTS es MiniMax (C66). */
  piper: boolean | null;
  /** Versión de la config de pci aplicada; null en modo local o si todavía no llegó. */
  configVersion: number | null;
  activeCalls: number;
}

/** Estado del voicebot: lo devuelven `GET /health` y el comando `health.check` (contrato §6). */
@Injectable()
export class HealthService {
  constructor(
    private readonly config: VoicebotConfig,
    private readonly livekit: LiveKitService,
    private readonly consumer: VoicebotQueueConsumer,
    private readonly calls: ActiveCallsService,
    private readonly tts: TtsService,
  ) {}

  async check(): Promise<Health> {
    const [livekit, piper] = await Promise.all([this.livekitUp(), this.tts.piperUp()]);
    const rabbitmq = this.consumer.connected;
    const minimax = Boolean(this.config.get<string>('MINIMAX_API_KEY'));
    return {
      ok: livekit && rabbitmq !== false && minimax && piper !== false,
      livekit,
      rabbitmq,
      minimax,
      piper,
      configVersion: this.config.version,
      activeCalls: this.calls.sipCount,
    };
  }

  private async livekitUp(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), LIVEKIT_TIMEOUT_MS)));
    try {
      return await Promise.race([this.livekit.rooms.listRooms().then(() => true), timeout]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
