import { fakeConfig } from '../config/testing';
import { LiveKitService } from './livekit.service';

describe('LiveKitService', () => {
  const env: Record<string, string> = {
    LIVEKIT_URL: 'wss://test.example.com',
    LIVEKIT_API_KEY: 'test-key',
    LIVEKIT_API_SECRET: 'test-secret-test-secret-test-secret',
    LIVEKIT_ROOM: 'test-room',
  };

  const service = new LiveKitService(fakeConfig(env));

  it('mintea el JWT del bot para el room pedido (o LIVEKIT_ROOM)', async () => {
    const jwt = await service.mintBotToken('voicebot-relay-int-201_a', 'int-201_a-escucha');
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
    expect(payload.sub).toBe('voicebot-relay-int-201_a');
    expect(payload.video.room).toBe('int-201_a-escucha');

    const fallback = JSON.parse(Buffer.from((await service.mintBotToken('bot-1')).split('.')[1], 'base64url').toString());
    expect(fallback.video.room).toBe('test-room');
  });
});
