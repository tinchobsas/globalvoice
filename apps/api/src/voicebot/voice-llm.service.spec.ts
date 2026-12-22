import { fakeConfig } from '../config/testing';
import { CLOSING_RULE, VoiceLlmService } from './voice-llm.service';

/** El system que se le manda al LLM: prompt de voz, lo de pci y, siempre al final, cómo hablar (C49). */
describe('VoiceLlmService: armado del system', () => {
  const bodies: { system?: string; messages: { role: string; content: string }[] }[] = [];

  beforeEach(() => {
    bodies.length = 0;
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const sse = 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hola."}}\n\n';
      return new Response(new Blob([sse]).stream(), { status: 200 });
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const drain = async (stream: AsyncIterable<string>) => {
    for await (const _ of stream);
  };

  it('delegate/guided: prompt de voz + lo de pci + el refuerzo de cómo hablar al final', async () => {
    const llm = new VoiceLlmService(fakeConfig({ MINIMAX_API_KEY: 'k', GLOBALVOICE_SYSTEM_PROMPT: 'PROMPT DE VOZ' }));
    await drain(llm.stream([{ role: 'user', content: 'hola' }], undefined, 'SYSTEM PROMPT DE PCI'));

    const system = bodies[0].system!;
    expect(system.indexOf('PROMPT DE VOZ')).toBe(0);
    expect(system.indexOf('SYSTEM PROMPT DE PCI')).toBeGreaterThan(0);
    expect(system.endsWith(CLOSING_RULE)).toBe(true);
  });

  it('modo local (sin nada de pci): igual cierra con el refuerzo', async () => {
    const llm = new VoiceLlmService(fakeConfig({ MINIMAX_API_KEY: 'k', GLOBALVOICE_SYSTEM_PROMPT: 'Sos Ana.' }));
    await drain(llm.stream([{ role: 'user', content: 'hola' }]));
    expect(bodies[0].system).toBe(`Sos Ana.\n\n${CLOSING_RULE}`);
  });

  it('el cierre prohíbe inventar acciones, salvo las que la indicación del flujo da por hechas', async () => {
    expect(CLOSING_RULE).toMatch(/Nunca digas que hiciste algo que no hiciste \(derivar, transferir, crear un ticket, agendar\)/);
    expect(CLOSING_RULE).toMatch(/solo podés confirmar una acción si la indicación del flujo dice que ya se hizo/);

    // guided con una acción ya hecha: la indicación llega al system, antes del cierre que la habilita.
    const llm = new VoiceLlmService(fakeConfig({ MINIMAX_API_KEY: 'k' }));
    await drain(llm.stream([{ role: 'user', content: 'gracias' }], undefined, 'Lo que tenés que comunicar ahora: Confirmale que se creó el ticket 42.'));
    const system = bodies[0].system!;
    expect(system.indexOf('Confirmale que se creó el ticket 42')).toBeGreaterThan(-1);
    expect(system.indexOf('Confirmale que se creó el ticket 42')).toBeLessThan(system.indexOf(CLOSING_RULE));
  });
});
