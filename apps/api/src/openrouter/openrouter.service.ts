import { HttpException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SupabaseService } from '../supabase/supabase.service';
import { CreditsService } from '../billing/credits.service';
import { EmailService } from '../email/email.service';

/**
 * Bloque de texto de un mensaje. `cache_control` marca el final de un prefijo
 * reutilizable (caché de prompt de Anthropic; OpenRouter lo traduce para
 * OpenAI/Gemini y lo ignora donde no aplica).
 */
export type ChatContentBlock = {
  type: 'text';
  text: string;
  cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' };
};

export type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatContentBlock[];
};

/** Marca un texto como prefijo cacheable. */
export function cachedBlock(text: string): ChatContentBlock {
  return { type: 'text', text, cache_control: { type: 'ephemeral' } };
}

export type ChatOptions = {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  // Para el control de costes: si se pasa orgId, registramos el consumo.
  orgId?: string;
  conversationId?: string | null;
  purpose?: string;
};

export type ChatResult = {
  content: string;
  /** `length` = el modelo se quedó sin tokens y la salida está cortada. */
  finishReason: string | null;
};

/**
 * Modelos multimodales para transcribir notas de voz, por orden de preferencia.
 * OpenRouter retira modelos sin aviso (gemini-2.5-flash desapareció y durante
 * dos semanas NINGUNA nota de voz se transcribió), así que si uno responde que
 * no existe se prueba el siguiente.
 */
const AUDIO_MODEL_FALLBACKS = [
  'google/gemini-2.5-flash-lite',
  'google/gemini-3.1-flash-lite',
  'mistralai/voxtral-small-24b-2507',
];

/**
 * Cliente para OpenRouter (gateway OpenAI-compatible a múltiples LLMs).
 * Centraliza la API key, la selección de modelo y el REGISTRO DE CONSUMO
 * (tokens + coste) de cada llamada, para el control de costes por organización.
 */
@Injectable()
export class OpenRouterService implements OnModuleInit {
  private readonly logger = new Logger(OpenRouterService.name);
  private apiKey!: string;
  private defaultModel!: string;
  private referer!: string;

  constructor(
    private readonly config: ConfigService,
    private readonly supabase: SupabaseService,
    // Opcional para no acoplar los tests/scripts al módulo de cobro.
    @Optional() private readonly wallet?: CreditsService,
    @Optional() private readonly email?: EmailService,
  ) {}

  onModuleInit() {
    this.apiKey = this.config.getOrThrow<string>('OPENROUTER_API_KEY');
    this.defaultModel =
      this.config.get<string>('OPENROUTER_DEFAULT_MODEL') ?? 'anthropic/claude-sonnet-4.6';
    this.referer = this.config.get<string>('WEB_URL') ?? 'http://localhost:3000';
  }

  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<string> {
    return (await this.chatDetailed(messages, options)).content;
  }

  /** Como `chat`, pero devuelve también por qué terminó el modelo (p.ej. `length`). */
  async chatDetailed(messages: ChatMessage[], options: ChatOptions = {}): Promise<ChatResult> {
    const model = options.model ?? this.defaultModel;
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': this.referer,
        'X-Title': 'WZP Setter',
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature ?? 0.8,
        max_tokens: options.maxTokens ?? 600,
        // Pide a OpenRouter que incluya el coste real de la generación.
        usage: { include: true },
        // Caché de prompt automática (Anthropic): el punto de corte avanza solo
        // con el historial, así cada turno de la misma conversación reutiliza
        // el anterior. Los bloques con `cache_control` explícito (system prompt
        // estable) se respetan además de esto. Solo en las respuestas del
        // setter: en llamadas sueltas (etiquetado, resúmenes…) el historial no
        // se repite y escribir la caché solo encarece la llamada un 25 %.
        ...(model.startsWith('anthropic/') && options.purpose === 'respond'
          ? { cache_control: { type: 'ephemeral' } }
          : {}),
      }),
    });

    const text = await res.text();
    if (!res.ok) {
      this.logger.error(`OpenRouter ${res.status}: ${text}`);
      if (res.status === 402) {
        // Saldo del proveedor agotado: es un problema de la plataforma, no del
        // cliente. El texto lo ve el cliente (Playground, panel): no debe
        // pedirle que recargue nada ni hablar de saldo. El detalle va al log.
        this.logger.error('Proveedor de IA sin saldo (402): el setter no puede responder hasta recargar');
        void this.notifyExhausted();
        throw new HttpException(
          'La IA no está disponible en este momento por una incidencia del servicio. Ya estamos en ello; vuelve a intentarlo en unos minutos.',
          503,
        );
      }
      throw new HttpException(`Error del modelo (${res.status})`, 502);
    }

    const data = JSON.parse(text) as {
      choices?: { message?: { content?: string }; finish_reason?: string | null }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        cost?: number;
        prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
      };
      cache_discount?: number | null;
    };

    // Registro de consumo (no bloquea ni rompe la respuesta si falla).
    if (options.orgId && data.usage) {
      void this.recordUsage(options, model, data.usage);
      const cached = data.usage.prompt_tokens_details?.cached_tokens ?? 0;
      if (data.usage.prompt_tokens && data.usage.prompt_tokens >= 1024) {
        this.logger.log(
          `Caché de prompt (${options.purpose ?? 'chat'}): ${cached}/${data.usage.prompt_tokens} tokens leídos de caché` +
            (typeof data.cache_discount === 'number' ? `, ahorro ${data.cache_discount.toFixed(4)} $` : ''),
        );
      }
    }

    const choice = data.choices?.[0];
    const content = choice?.message?.content?.trim();
    if (!content) {
      throw new HttpException('El modelo no devolvió respuesta', 502);
    }
    const finishReason = choice?.finish_reason ?? null;
    if (finishReason === 'length') {
      this.logger.warn(
        `El modelo ${model} agotó max_tokens (${options.maxTokens ?? 600}); la respuesta puede estar cortada` +
          (options.conversationId ? ` (conv ${options.conversationId})` : ''),
      );
    }
    return { content, finishReason };
  }

  /**
   * Transcribe un audio (nota de voz) con un modelo multimodal. Devuelve el
   * texto o null si el modelo no pudo entenderlo.
   */
  async transcribeAudio(
    audio: Buffer,
    mime: string,
    options: Pick<ChatOptions, 'orgId' | 'conversationId'> = {},
  ): Promise<string | null> {
    const format = /ogg|opus/i.test(mime)
      ? 'ogg'
      : /mp4|m4a|aac/i.test(mime)
        ? 'm4a'
        : /wav/i.test(mime)
          ? 'wav'
          : 'mp3';
    const preferred = this.config.get<string>('OPENROUTER_AUDIO_MODEL')?.trim();
    const models = [...new Set([preferred, ...AUDIO_MODEL_FALLBACKS].filter((m): m is string => Boolean(m)))];
    const body = {
      temperature: 0,
      max_tokens: 1500,
      usage: { include: true },
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                'Transcribe literalmente esta nota de voz en su idioma original. ' +
                'Devuelve solo la transcripción, sin comillas ni comentarios. ' +
                'Si no hay voz inteligible, responde exactamente: [inaudible]',
            },
            { type: 'input_audio', input_audio: { data: audio.toString('base64'), format } },
          ],
        },
      ],
    };

    for (const model of models) {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': this.referer,
          'X-Title': 'WZP Setter',
        },
        body: JSON.stringify({ model, ...body }),
      });
      const text = await res.text();
      if (!res.ok) {
        this.logger.error(`OpenRouter (audio, ${model}) ${res.status}: ${text}`);
        // Modelo retirado / no disponible / sin proveedor: probamos el siguiente.
        // Otros errores (sin saldo, petición inválida) no mejoran cambiando de modelo.
        if ([400, 404, 429, 502, 503].includes(res.status)) continue;
        return null;
      }
      const data = JSON.parse(text) as {
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number };
      };
      if (options.orgId && data.usage) {
        void this.recordUsage({ ...options, purpose: 'transcribe' }, model, data.usage);
      }
      const out = data.choices?.[0]?.message?.content?.trim() ?? '';
      if (!out || /^\[inaudible\]$/i.test(out)) return null;
      return out;
    }
    this.logger.error(`Ningún modelo de audio disponible (${models.join(', ')}); la nota de voz queda sin transcribir`);
    return null;
  }

  private async recordUsage(
    options: ChatOptions,
    model: string,
    usage: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      cost?: number;
    },
  ) {
    try {
      const prompt = usage.prompt_tokens ?? 0;
      const completion = usage.completion_tokens ?? 0;
      const total = usage.total_tokens ?? prompt + completion;
      const { data } = await this.supabase.admin
        .from('ai_usage')
        .insert({
          organization_id: options.orgId,
          conversation_id: options.conversationId ?? null,
          model,
          purpose: options.purpose ?? 'chat',
          prompt_tokens: prompt,
          completion_tokens: completion,
          total_tokens: total,
          cost_usd: usage.cost ?? 0,
        })
        .select('id')
        .single();
      // Descuenta del monedero de créditos (no hace nada en cuentas legacy).
      if (this.wallet && options.orgId && data?.id && usage.cost) {
        await this.wallet.consume(options.orgId, usage.cost, data.id as string);
      }
    } catch (err) {
      this.logger.warn(`No se pudo registrar el consumo de IA: ${String(err)}`);
    }
  }

  /**
   * Aviso inmediato (panel → Errores + correo a los admins de plataforma) la
   * primera vez que el proveedor responde 402. El aviso de "saldo bajo" del
   * cron es preventivo y horario; este es el de "YA está parado". Se repite
   * como mucho cada hora mientras dure (dedupe persistente en error_logs, no
   * en memoria: en serverless cada tick puede ser una instancia nueva).
   */
  private async notifyExhausted(): Promise<void> {
    try {
      const since = new Date(Date.now() - 60 * 60_000).toISOString();
      const { count } = await this.supabase.admin
        .from('error_logs')
        .select('id', { count: 'exact', head: true })
        .eq('source', 'balance')
        .eq('level', 'error')
        .gte('created_at', since);
      if ((count ?? 0) > 0) return;
      const message =
        'SALDO DEL PROVEEDOR DE IA AGOTADO: el setter ha dejado de responder en TODAS las cuentas (402). Recarga ahora; los mensajes pendientes se reintentan solos cada 10 minutos durante 24 h.';
      await this.supabase.admin
        .from('error_logs')
        .insert({ level: 'error', source: 'balance', message, status_code: 402 });
      if (!this.email) return;
      const { data } = await this.supabase.admin.from('profiles').select('email').eq('is_platform_admin', true);
      for (const row of data ?? []) {
        if (!row.email) continue;
        await this.email.send({
          to: row.email as string,
          template: 'provider_balance_low',
          content: {
            subject: 'URGENTE: el setter se ha quedado sin saldo de IA',
            html: `<p>${message}</p>`,
          },
        });
      }
    } catch (err) {
      this.logger.warn(`No se pudo avisar del saldo agotado: ${String(err)}`);
    }
  }

  /** Total de tokens consumidos por una organización HOY (UTC). Para límites. */
  async tokensUsedToday(orgId: string): Promise<number> {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const { data } = await this.supabase.admin
      .from('ai_usage')
      .select('total_tokens')
      .eq('organization_id', orgId)
      .gte('created_at', startOfDay.toISOString());
    return (data ?? []).reduce((sum, r) => sum + ((r.total_tokens as number) ?? 0), 0);
  }

  /**
   * Saldo de la cuenta de OpenRouter (créditos comprados vs. consumidos).
   * Lo usa el cron para avisar antes de que el setter se quede sin saldo (402).
   */
  async credits(): Promise<{ total: number; used: number; remaining: number }> {
    const res = await fetch('https://openrouter.ai/api/v1/credits', {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    if (!res.ok) throw new Error(`OpenRouter credits ${res.status}`);
    const body = (await res.json()) as { data?: { total_credits?: number; total_usage?: number } };
    const total = Number(body.data?.total_credits ?? 0);
    const used = Number(body.data?.total_usage ?? 0);
    return { total, used, remaining: Math.max(0, total - used) };
  }
}
