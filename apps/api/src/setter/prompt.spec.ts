import { buildSystemPrompt, buildSystemPromptParts, splitBubbles, stripInternalDirectives } from './prompt';
import type { Agent } from '../agents/agents.types';
import type { SetterConfig } from './setter-config.types';

const agent = {
  kind: 'setter',
  persona_name: 'Lucía',
  identity_role: 'asesora',
  objective: 'agendar una llamada',
  tone: 'cercano',
  instructions: 'INSTRUCCIONES_LARGAS_DEL_AGENTE',
  rules: null,
  calendar_mode: 'slots',
  call_duration_min: 30,
  uses_stages: false,
} as unknown as Agent;
const business = { company_name: 'Acme', multi_bubble: true } as unknown as SetterConfig;

describe('buildSystemPromptParts (caché de prompt)', () => {
  const ctx = {
    business,
    agent,
    now: { text: 'lunes 29 de diciembre de 2026, 16:05', timezone: 'Europe/Madrid' },
    mediaAssets: [{ name: 'A1 Apertura', kind: 'audio', description: 'al empezar' }],
  };

  it('deja en el bloque estable lo común y fuera lo propio de la llamada', () => {
    const p = buildSystemPromptParts(ctx, 'Goro', 'martes 10:00', 'Quiere perder grasa', 'BASE_PLATAFORMA');
    expect(p.stable).toContain('BASE_PLATAFORMA');
    expect(p.stable).toContain('INSTRUCCIONES_LARGAS_DEL_AGENTE');
    expect(p.stable).toContain('A1 Apertura');
    expect(p.stable).toContain('SI LA PERSONA PIDE HABLAR MÁS TARDE');
    for (const v of ['Goro', '16:05', 'Quiere perder grasa', 'martes 10:00']) {
      expect(p.stable).not.toContain(v);
      expect(p.dynamic).toContain(v);
    }
  });

  it('el bloque estable no cambia entre conversaciones del mismo agente', () => {
    const a = buildSystemPromptParts(ctx, 'Goro', null, 'lead A', null);
    const b = buildSystemPromptParts(
      { ...ctx, now: { text: 'martes 30 de diciembre de 2026, 09:00', timezone: 'Europe/Madrid' } },
      'Ana',
      null,
      'lead B',
      null,
    );
    expect(a.stable).toBe(b.stable);
    expect(a.dynamic).not.toBe(b.dynamic);
  });

  it('buildSystemPrompt sigue devolviendo el prompt completo', () => {
    const p = buildSystemPromptParts(ctx, 'Goro', null, null, null);
    expect(buildSystemPrompt(ctx, 'Goro', null, null, null)).toBe(`${p.stable}\n\n${p.dynamic}`);
  });
});

describe('stripInternalDirectives', () => {
  it('quita anotaciones entre corchetes', () => {
    expect(stripInternalDirectives('vale [AÑADIR ETIQUETA: Llamada] te paso el enlace')).toBe('vale te paso el enlace');
  });

  it('no deja restos con corchetes anidados', () => {
    expect(stripInternalDirectives('hasta luego [[RETOMAR: mañana por la tarde]]')).toBe('hasta luego');
    expect(stripInternalDirectives('[[x]]')).toBe('');
  });
});

describe('splitBubbles', () => {
  it('separa por el token y por saltos de línea', () => {
    expect(splitBubbles('hola\n|||\nqué tal?\nbien')).toEqual(['hola', 'qué tal?', 'bien']);
  });

  it('descarta globos sin texto (restos de marcas)', () => {
    expect(splitBubbles('te paso el enlace\n|||\n[[RETOMAR: luego]]\n|||\n…')).toEqual(['te paso el enlace']);
  });
});
