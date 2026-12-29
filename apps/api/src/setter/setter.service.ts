import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OpenRouterService, cachedBlock, type ChatMessage } from '../openrouter/openrouter.service';
import { SupabaseService } from '../supabase/supabase.service';
import { CalendarService } from '../calendar/calendar.service';
import { PlatformSettingsService } from '../platform/platform-settings.service';
import { ErrorLogService } from '../platform/error-log.service';
import { AgentsService } from '../agents/agents.service';
import { effectiveBehavior, type Agent } from '../agents/agents.types';
import { StagesService } from '../stages/stages.service';
import { SetterConfigService } from './setter-config.service';
import { MediaService, mediaMessageContent, type MediaAsset } from '../media/media.service';
import { extractMediaDirectives, type MediaRef } from './media-directive';
import {
  RESUME_DIRECTIVE_RE,
  extractResumeDirective,
  formatDateTimeEs,
  formatShortEs,
  safeTz,
  timezoneForPhone,
} from '../common/time';
import { dropInternalReasoning, stripThinkingBlocks } from '../common/reasoning';
import {
  BUBBLE_SEPARATOR,
  buildSystemPromptParts,
  humanDelayMs,
  humanizePunctuation,
  splitBubbles,
  stripEmojis,
  stripInternalDirectives,
} from './prompt';

export type Bubble = {
  content: string;
  delayMs: number;
  /** Archivo de la biblioteca que se envía justo después de este texto. */
  media?: { id: string; name: string; kind: string };
};

export type RespondOptions = {
  /** Agente ya resuelto por el llamador (evita resolverlo dos veces). */
  agent?: Agent | null;
  /** Forzar un agente concreto por id. */
  agentId?: string | null;
  contactName?: string | null;
  persist?: boolean;
};

/**
 * Tope de tokens de salida por respuesta. Solo se paga lo que el modelo escribe
 * de verdad (una respuesta normal son 100-500 tokens); el tope alto evita que
 * una respuesta con razonamiento largo salga vacía o cortada.
 */
const RESPOND_MAX_TOKENS = 2500;

type StoredMessage = {
  id: string;
  role: 'contact' | 'assistant' | 'agent' | 'system';
  content: string;
  created_at: string;
};

@Injectable()
export class SetterService {
  private readonly logger = new Logger(SetterService.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly openrouter: OpenRouterService,
    private readonly setterConfig: SetterConfigService,
    private readonly calendar: CalendarService,
    private readonly platformSettings: PlatformSettingsService,
    private readonly config: ConfigService,
    private readonly agents: AgentsService,
    private readonly stages: StagesService,
    private readonly media: MediaService,
    private readonly errorLog: ErrorLogService,
  ) {}

  /**
   * Genera la respuesta del agente para una conversación: lee la Base de
   * Conocimiento del negocio + el agente que atiende + el historial, llama al
   * modelo, divide en burbujas humanas, las persiste y las devuelve con sus
   * retardos.
   */
  async respond(
    orgId: string,
    conversationId: string,
    opts: RespondOptions = {},
  ): Promise<Bubble[]> {
    const persist = opts.persist ?? true;
    const ctx = await this.buildContext(orgId, conversationId, opts);
    if (!ctx) return [];
    const { cfg, agent, messages, timezone, mediaAssets } = ctx;

    const model = this.modelFor(agent, cfg);
    const first = await this.openrouter.chatDetailed(messages, {
      model,
      orgId,
      conversationId,
      purpose: 'respond',
      // Margen de sobra para el bloque privado de razonamiento + el mensaje.
      // Con 800 se cortaba: Claude razona largo y el lead recibía la respuesta
      // vacía o a medias (en producción, ~3 % de las respuestas).
      maxTokens: RESPOND_MAX_TOKENS,
    });
    let rawModel = first.content;
    if (first.finishReason === 'length') {
      // Se quedó sin tokens: si el corte cayó dentro del mensaje, lo que hay es
      // media respuesta. Se pide otra vez, breve, antes que mandar algo a medias.
      this.logger.warn(`Conversación ${conversationId}: respuesta cortada por longitud; se vuelve a generar más breve`);
      rawModel = await this.openrouter.chat(
        [
          ...messages,
          { role: 'assistant', content: rawModel },
          {
            role: 'user',
            content:
              '[INSTRUCCIÓN DEL SISTEMA. Este texto NO lo ha escrito la persona.] Tu respuesta se ha cortado y la persona NO la ha recibido. Vuelve a escribir ÚNICAMENTE lo que le dirías, completo pero breve (como mucho tres mensajes cortos), sin razonamiento previo.',
          },
        ],
        { model, orgId, conversationId, purpose: 'respond', maxTokens: RESPOND_MAX_TOKENS },
      );
    }

    // La persona pidió hablar más tarde: el modelo lo marca y el sistema
    // retoma la conversación a esa hora (sin seguimientos antes).
    const { text: raw, resumeAt } = extractResumeDirective(rawModel, timezone);
    if (resumeAt) {
      await this.supabase.admin
        .from('conversations')
        .update({ resume_at: resumeAt.toISOString() })
        .eq('id', conversationId);
      this.logger.log(`Conversación ${conversationId}: retomar el ${resumeAt.toISOString()} (${timezone})`);
    } else if (RESUME_DIRECTIVE_RE.test(rawModel)) {
      this.logger.warn(`Conversación ${conversationId}: marca RETOMAR inválida ignorada`);
    }

    let bubbles = this.toBubblesWithMedia(raw, cfg, agent, mediaAssets, conversationId);

    // Si TODA la salida era razonamiento interno (toBubbles lo filtra), no
    // dejamos a la persona sin respuesta: se lo pedimos otra vez, más claro.
    if (bubbles.length === 0 && rawModel.trim()) {
      this.logger.warn(`Conversación ${conversationId}: la respuesta era solo razonamiento interno; se vuelve a generar`);
      rawModel = await this.openrouter.chat(
        [
          ...messages,
          { role: 'assistant', content: rawModel },
          {
            role: 'user',
            content:
              '[INSTRUCCIÓN DEL SISTEMA. Este texto NO lo ha escrito la persona.] Eso era tu razonamiento, no un mensaje: la persona NO lo ha recibido. Escribe ahora ÚNICAMENTE lo que le dirías a ella, en segunda persona, breve y natural. Sin analizar, sin explicar qué vas a hacer.',
          },
        ],
        { model, orgId, conversationId, purpose: 'respond', maxTokens: RESPOND_MAX_TOKENS },
      );
      bubbles = this.toBubblesWithMedia(
        extractResumeDirective(rawModel, timezone).text,
        cfg,
        agent,
        mediaAssets,
        conversationId,
      );
    }

    // Persistimos cada burbuja como un mensaje del asistente (salvo que el
    // llamador prefiera persistir él mismo según se vayan enviando).
    if (persist && bubbles.length > 0) {
      // Si la burbuja lleva archivo, el texto guardado incluye SIEMPRE la marca
      // "[Audio: …]": es lo que el modelo ve en el historial del turno siguiente.
      // Sin ella no sabía que ya lo había enviado y lo volvía a mandar.
      //
      // OJO: todas las filas deben tener LAS MISMAS claves. PostgREST rechaza la
      // inserción en bloque si no ("All object keys must match"): cuando una
      // burbuja llevaba `metadata` y las demás no, NINGUNA se guardaba, el
      // modelo no veía su propio turno y volvía a saludar y a mandar el audio.
      const rows = bubbles.map((b) => ({
        conversation_id: conversationId,
        organization_id: orgId,
        role: 'assistant' as const,
        content: b.media
          ? mediaMessageContent({ kind: b.media.kind as MediaAsset['kind'], name: b.media.name }, b.content)
          : b.content,
        metadata: b.media ? { media: b.media, source: 'ai' } : {},
      }));
      const { error } = await this.supabase.admin.from('messages').insert(rows);
      if (error) {
        this.logger.error(`No se pudieron guardar las respuestas (${conversationId}): ${error.message}`);
        void this.errorLog.log({
          level: 'error',
          source: 'respond',
          message: `No se pudo guardar la respuesta del bot en la conversación ${conversationId}: ${error.message}`,
          organizationId: orgId,
        });
      }

      await this.supabase.admin
        .from('conversations')
        .update({ last_message_at: new Date().toISOString() })
        .eq('id', conversationId);
    }

    return bubbles;
  }

  /**
   * Genera un SEGUIMIENTO: el lead no ha contestado al último mensaje del bot.
   * Devuelve [] si el modelo decide que no procede insistir (el lead se despidió,
   * dijo que no, ya está agendado…).
   */
  async followUp(
    orgId: string,
    conversationId: string,
    opts: RespondOptions & {
      step: number;
      total: number;
      silentMinutes: number;
      /** Textos de los seguimientos ya enviados en esta racha de silencio. */
      previous?: string[];
      /** La persona pidió que le escribiéramos más tarde y ya es el momento. */
      resume?: boolean;
    },
  ): Promise<Bubble[]> {
    const ctx = await this.buildContext(orgId, conversationId, opts);
    if (!ctx) return [];
    const { cfg, agent, messages, nowText } = ctx;

    if (opts.resume) {
      messages.push({
        role: 'user',
        content:
          `[INSTRUCCIÓN DEL SISTEMA — RETOMAR LA CONVERSACIÓN. Este texto NO lo ha escrito la persona.]\n` +
          `La persona te pidió que le escribieras más tarde y quedaste en hacerlo. Ya es el momento acordado (ahora es ${nowText}).\n` +
          `- Escribe un mensaje breve y natural retomando donde lo dejasteis, como quien cumple lo prometido ("buenas, ¿qué tal? ya con más calma, te cuento…"). Sin reproches, sin decir cuánto tiempo ha pasado y sin repetir lo ya dicho.\n` +
          `- Si tenía pendiente ver algo (un vídeo, un enlace), pregúntale si pudo verlo; si quedó una pregunta en el aire, retómala de forma ligera.\n` +
          `- Muy breve: una o dos frases, una sola burbuja salvo que sea imprescindible.\n` +
          `- Si en el historial la persona ya se despidió del todo, dijo que no le interesa o pidió que no le escribas, responde EXACTAMENTE: NO_SEGUIMIENTO`,
      });
      const rawResume = await this.openrouter.chat(messages, {
        model: this.modelFor(agent, cfg),
        orgId,
        conversationId,
        purpose: 'followup',
        temperature: 0.7,
      });
      if (/NO_SEGUIMIENTO/i.test(rawResume) || !rawResume.trim()) return [];
      return this.toBubbles(extractResumeDirective(rawResume, ctx.timezone).text, cfg, agent).slice(0, 2);
    }

    const n = opts.step + 1;
    const last = n >= opts.total;
    const silence =
      opts.silentMinutes >= 2880
        ? `${Math.round(opts.silentMinutes / 1440)} días`
        : opts.silentMinutes >= 120
          ? `${Math.round(opts.silentMinutes / 60)} horas`
          : `${opts.silentMinutes} minutos`;

    const previous = (opts.previous ?? []).map((t) => t.trim()).filter(Boolean);
    const previousBlock = previous.length
      ? `\nYA LE HAS ENVIADO ESTOS MENSAJES SIN RESPUESTA (PROHIBIDO repetirlos, parafrasearlos o volver a preguntar lo mismo con otras palabras):\n` +
        previous.map((t) => `  · "${t}"`).join('\n') +
        `\n`
      : '';

    // Va como turno de usuario (no de sistema): Claude exige que la conversación
    // termine en un mensaje del usuario y aquí el último turno real es del bot.
    messages.push({
      role: 'user',
      content:
        `[INSTRUCCIÓN DEL SISTEMA — SEGUIMIENTO AUTOMÁTICO. Este texto NO lo ha escrito el lead; el lead no ha dicho nada.]\n` +
        `El lead lleva ${silence} sin contestar. Escribe ahora el seguimiento ${n} de ${opts.total}` +
        (last ? ' (el ÚLTIMO)' : '') +
        `.\n` +
        previousBlock +
        (n === 1
          ? `- Retoma de forma natural lo que quedó pendiente, pero desde otro ángulo: si le pasaste un vídeo o enlace, pregúntale qué le pareció; si le hiciste una pregunta, NO la repitas: dale un motivo breve para contestar o pregúntale otra cosa relacionada. Tono ligero, como quien escribe de pasada.\n`
          : last
            ? `- Es el último intento: cierra con elegancia dejando la puerta abierta (que te escriba cuando le encaje), sin reproches ni presión. Ángulo distinto a todo lo anterior.\n`
            : `- Cambia de ángulo respecto a los seguimientos anteriores: aporta algo nuevo (un dato útil, un beneficio concreto, una objeción típica resuelta en una frase o una pregunta distinta). No vuelvas a preguntar si vio algo si ya se lo preguntaste.\n`) +
        `- Muy breve: una o dos frases, una sola burbuja salvo que sea imprescindible. Sin saludos largos ni repetir lo ya dicho.\n` +
        `- Si en la conversación el lead ya se despidió, dijo claramente que no le interesa, pidió que no le escribas, ya agendó, le dijiste que no encajaba y se cerró la conversación, o insistir sería inoportuno, responde EXACTAMENTE: NO_SEGUIMIENTO`,
    });

    const raw = await this.openrouter.chat(messages, {
      model: this.modelFor(agent, cfg),
      orgId,
      conversationId,
      purpose: 'followup',
      temperature: 0.7,
    });
    if (/NO_SEGUIMIENTO/i.test(raw) || !raw.trim()) return [];

    // Como mucho dos burbujas: un seguimiento no es una parrafada.
    return this.toBubbles(raw, cfg, agent).slice(0, 2);
  }

  /**
   * Mensaje redactado por la IA a partir de una INDICACIÓN del negocio (nodo
   * «Mensaje con IA» de los workflows): p. ej. «pregúntale qué le está costando,
   * distinto cada vez» o «mándale el caso que encaje con su problema». El modelo
   * conoce el agente, la Base de Conocimiento, el historial y la biblioteca de
   * archivos, así que puede adjuntar uno con la marca [[ARCHIVO: …]].
   * Devuelve [] si el modelo decide que no procede escribir (NO_MENSAJE).
   */
  async composeMessage(
    orgId: string,
    conversationId: string,
    instruction: string,
    opts: RespondOptions = {},
  ): Promise<Bubble[]> {
    const ctx = await this.buildContext(orgId, conversationId, opts);
    if (!ctx) return [];
    const { cfg, agent, messages, timezone, mediaAssets, nowText } = ctx;
    const model = this.modelFor(agent, cfg);

    const last = messages[messages.length - 1];
    const leadSpokeLast = last?.role === 'user';
    messages.push({
      role: 'user',
      content:
        `[INSTRUCCIÓN DEL SISTEMA — MENSAJE PROGRAMADO. Este texto NO lo ha escrito la persona${leadSpokeLast ? '' : '; la persona no ha dicho nada nuevo'}.]\n` +
        `Ahora es ${nowText}. El negocio ha programado que le escribas ahora con esta indicación:\n` +
        `«${instruction.trim()}»\n` +
        `- Escribe SOLO el mensaje para la persona, en tu estilo habitual y teniendo en cuenta todo el historial (no repitas lo ya dicho ni vuelvas a saludar si ya os habéis saludado).\n` +
        `- Breve: una a tres burbujas como mucho.\n` +
        (mediaAssets.length
          ? `- Si la indicación pide enviar un archivo de la biblioteca, elige el que mejor encaje con lo que la persona ha contado y usa su marca; si ninguno encaja o ya se lo enviaste, no mandes ninguno.\n`
          : '') +
        `- Si escribirle ahora sería inoportuno (ya se despidió, pidió que no le escribas, ya agendó o la conversación se cerró), responde EXACTAMENTE: NO_MENSAJE`,
    });

    const raw = await this.openrouter.chat(messages, {
      model,
      orgId,
      conversationId,
      purpose: 'workflow_message',
      temperature: 0.7,
      maxTokens: RESPOND_MAX_TOKENS,
    });
    if (/NO_MENSAJE/i.test(raw) || !raw.trim()) return [];
    const text = extractResumeDirective(raw, timezone).text;
    return this.toBubblesWithMedia(text, cfg, agent, mediaAssets, conversationId).slice(0, 3);
  }

  private modelFor(agent: Agent, cfg: { model: string | null }): string | undefined {
    return (
      agent.model ?? cfg.model ?? this.config.get<string>('OPENROUTER_DEFAULT_MODEL') ?? undefined
    );
  }

  /**
   * Como `toBubbles`, pero respetando las marcas `[[ARCHIVO: …]]`: el archivo
   * se engancha a la última burbuja del texto que lo precede (o va solo si no
   * hay texto antes). Primero quitamos el bloque de razonamiento para que una
   * marca dentro de él no dispare un envío.
   */
  private toBubblesWithMedia(
    rawModel: string,
    cfg: Parameters<typeof effectiveBehavior>[0],
    agent: Agent,
    assets: MediaRef[],
    conversationId: string,
  ): Bubble[] {
    if (assets.length === 0) return this.toBubbles(rawModel, cfg, agent);
    const { segments, unknown, hasMedia } = extractMediaDirectives(stripThinkingBlocks(rawModel), assets);
    if (unknown.length) {
      this.logger.warn(`Conversación ${conversationId}: archivo desconocido en la respuesta: ${unknown.join(' · ')}`);
    }
    if (!hasMedia) return this.toBubbles(segments.map((seg) => seg.text).join('\n'), cfg, agent);
    const out: Bubble[] = [];
    for (const seg of segments) {
      const part = this.toBubbles(seg.text, cfg, agent);
      out.push(...part);
      if (seg.media) {
        const lastBubble = part.length ? out[out.length - 1] : null;
        if (lastBubble) lastBubble.media = seg.media;
        else out.push({ content: '', delayMs: 1500, media: seg.media });
      }
    }
    return out;
  }

  private toBubbles(rawModel: string, cfg: Parameters<typeof effectiveBehavior>[0], agent: Agent): Bubble[] {
    const behavior = effectiveBehavior(cfg, agent) as {
      multi_bubble: boolean;
      min_delay_ms: number;
      max_delay_ms: number;
    };
    // Primero fuera el bloque privado de razonamiento (<pensamiento>…), si lo hay.
    const raw = stripThinkingBlocks(rawModel);
    // En modo "un solo mensaje" el separador de burbujas no debe llegar al
    // lead: las partes se juntan en un único texto (ocurrió en producción).
    const candidates = behavior.multi_bubble
      ? splitBubbles(raw)
      : [
          humanizePunctuation(
            stripEmojis(
              stripInternalDirectives(
                raw
                  .split(BUBBLE_SEPARATOR)
                  .map((p) => p.trim())
                  .filter(Boolean)
                  .join('\n'),
              ),
            ),
          ),
        ].filter((p) => /[\p{L}\p{N}]/u.test(p));
    // Y fuera cualquier globo que sea el modelo pensando en voz alta sobre la
    // persona ("le recomiendo el vídeo sin ofrecer llamada"): llegó a enviarse.
    const { kept: parts, dropped } = dropInternalReasoning(candidates);
    if (dropped.length > 0) {
      this.logger.warn(
        `Descartado razonamiento interno del modelo (${dropped.length} globo/s): ${dropped
          .map((d) => JSON.stringify(d.slice(0, 160)))
          .join(' · ')}`,
      );
    }
    return parts.map((content) => ({
      content,
      delayMs: humanDelayMs(content, behavior.min_delay_ms, behavior.max_delay_ms),
    }));
  }

  /** Base de Conocimiento + agente + historial → mensajes para el modelo. */
  private async buildContext(orgId: string, conversationId: string, opts: RespondOptions) {
    const cfg = await this.setterConfig.getOrCreate(orgId);

    // Contexto que dejó el lead al registrarse (respuestas del formulario, incl.
    // la de cualificación), para que el bot adapte el trato desde el inicio.
    const { data: conv } = await this.supabase.admin
      .from('conversations')
      .select('lead_context, agent_id, channel_id, mode, contact_handle')
      .eq('id', conversationId)
      .maybeSingle();
    const leadContext = (conv?.lead_context as string | null) ?? null;

    // Reloj para el modelo, en la hora de la persona (por el prefijo de su
    // teléfono; si no se reconoce, la del negocio).
    const timezone = safeTz(
      timezoneForPhone(conv?.contact_handle as string | null) ?? cfg.timezone,
    );
    const nowMs = Date.now();
    const nowText = formatDateTimeEs(nowMs, timezone);

    // Qué agente atiende: el que nos pasan, el forzado por id o el resuelto por
    // conversación → canal → setter por defecto.
    const agent =
      opts.agent ??
      (opts.agentId
        ? await this.agents.get(orgId, opts.agentId)
        : await this.agents.resolveForConversation(orgId, {
            agent_id: (conv?.agent_id as string | null) ?? null,
            channel_id: (conv?.channel_id as string | null) ?? null,
            mode: (conv?.mode as string | null) ?? null,
          }));
    if (!agent) {
      this.logger.warn(`La org ${orgId} no tiene ningún agente activo; no se responde`);
      return null;
    }

    // Si el modo de agenda es "huecos", calculamos disponibilidad real para que
    // el bot ofrezca horas que de verdad están libres en el calendario.
    let availabilityText: string | null = null;
    if (agent.kind !== 'support' && agent.calendar_mode === 'slots' && agent.default_calendar_id) {
      availabilityText = await this.calendar.getAvailabilityText(
        orgId,
        agent.default_calendar_id,
        agent.call_duration_min,
      );
    }

    // Solo las etapas del pipeline del agente.
    const stageNames = agent.pipeline_id
      ? (await this.stages.list(orgId))
          .filter((s) => s.pipeline_id === agent.pipeline_id)
          .map((s) => s.name)
      : null;

    const { data: history } = await this.supabase.admin
      .from('messages')
      .select('id, role, content, created_at')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: true });

    // Entrenamiento base común (definido por el super-admin) que hereda esta org.
    const globalBasePrompt = await this.platformSettings.getBasePrompt();

    // Archivos que este agente puede enviar (biblioteca de la organización).
    let mediaAssets: (MediaRef & { description: string | null })[] = [];
    try {
      mediaAssets = (await this.media.forAi(orgId, agent.id)).map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        description: a.description,
      }));
    } catch (err) {
      this.logger.warn(`No se pudo cargar la biblioteca de archivos: ${String(err)}`);
    }

    // El system prompt va en dos bloques: el estable (igual para todas las
    // conversaciones de este agente) marcado para la caché de prompt del
    // proveedor, y el propio de esta llamada (nombre, hora, lead, huecos).
    const prompt = buildSystemPromptParts(
      // El formato de salida (burbujas o un solo mensaje) debe ser el mismo
      // que luego aplica toBubbles: el del agente si tiene ajustes propios.
      { business: effectiveBehavior(cfg, agent), agent, stageNames, now: { text: nowText, timezone }, mediaAssets },
      opts.contactName,
      availabilityText,
      leadContext,
      globalBasePrompt,
    );
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: [cachedBlock(prompt.stable), ...(prompt.dynamic ? [{ type: 'text' as const, text: prompt.dynamic }] : [])],
      },
      // Cada mensaje lleva su fecha/hora: así el modelo sabe cuánto tiempo ha
      // pasado y no confunde "mañana" con "dentro de diez minutos".
      ...(history ?? [])
        .filter((m: StoredMessage) => m.role !== 'system')
        .map((m: StoredMessage): ChatMessage => {
          const at = Date.parse(m.created_at);
          const stamp = Number.isFinite(at) ? `[${formatShortEs(at, timezone)}] ` : '';
          return {
            role: m.role === 'contact' ? 'user' : 'assistant',
            content: `${stamp}${m.content}`,
          };
        }),
    ];

    return { cfg, agent, messages, timezone, nowText, mediaAssets };
  }
}
