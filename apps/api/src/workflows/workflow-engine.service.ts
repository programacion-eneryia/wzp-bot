import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import { MessagingService } from '../messaging/messaging.service';
import { WorkflowsService, type WorkflowRow } from './workflows.service';
import { AgentsService } from '../agents/agents.service';
import { SetterService } from '../setter/setter.service';
import { renderMessage, resolveVariables } from './variables';
import { safeWebhookUrlOrNull } from '../common/url-safety';
import type {
  WorkflowDefinition,
  WorkflowNode,
  WorkflowTrigger,
} from './workflows.types';

/** Lock obsoleto: un run "en curso" más de esto se reclama. */
const LOCK_STALE_MS = 3 * 60 * 1000;
const RUN_BATCH = 20;
/** Tope de nodos "instantáneos" procesados de una vez (evita bucles infinitos). */
const MAX_STEPS = 30;

type RunRow = {
  id: string;
  organization_id: string;
  workflow_id: string;
  conversation_id: string;
  status: string;
  current_node_id: string | null;
  next_run_at: string | null;
  context: Record<string, unknown>;
};

@Injectable()
export class WorkflowEngineService {
  private readonly logger = new Logger(WorkflowEngineService.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly workflows: WorkflowsService,
    private readonly messaging: MessagingService,
    private readonly agents: AgentsService,
    private readonly setter: SetterService,
  ) {}

  // ===========================================================================
  //  ARRANQUE
  // ===========================================================================

  /**
   * Inscribe una conversación en el workflow ACTIVO que coincida con el trigger.
   * Devuelve true si se inició un run. No duplica (índice único por conv+wf).
   */
  async startForConversation(
    orgId: string,
    conversationId: string,
    trigger: WorkflowTrigger,
    opts: { stage?: string } = {},
  ): Promise<boolean> {
    const wf = await this.workflows.findActiveByTrigger(orgId, trigger, {
      stage: opts.stage,
      conversationId,
    });
    if (!wf) return false;
    return this.enroll(wf, conversationId);
  }

  /** Inscribe explícitamente una conversación en un workflow concreto (manual). */
  async enrollById(orgId: string, workflowId: string, conversationId: string): Promise<boolean> {
    const wf = await this.workflows.get(orgId, workflowId);
    // Seguridad (IDOR): el `conversationId` viene del cliente. Confirmamos que la
    // conversación pertenece a la MISMA organización antes de inscribirla.
    const { data: conv } = await this.supabase.admin
      .from('conversations')
      .select('id')
      .eq('id', conversationId)
      .eq('organization_id', orgId)
      .maybeSingle();
    if (!conv) {
      throw new NotFoundException('Conversación no encontrada');
    }
    return this.enroll(wf, conversationId);
  }

  /** Inscripción interna (trigger webhook): conversación ya validada por el servidor. */
  async enrollInternal(orgId: string, workflowId: string, conversationId: string): Promise<boolean> {
    const wf = await this.workflows.get(orgId, workflowId);
    return this.enroll(wf, conversationId);
  }

  private async enroll(wf: WorkflowRow, conversationId: string): Promise<boolean> {
    const def = normalizeDefinition(wf.definition);
    const entry = entryNodeId(def);
    if (!entry) {
      this.logger.warn(`Workflow ${wf.id} sin nodo de inicio; no se inscribe.`);
      return false;
    }

    const { error } = await this.supabase.admin.from('workflow_runs').insert({
      organization_id: wf.organization_id,
      workflow_id: wf.id,
      conversation_id: conversationId,
      status: 'active',
      current_node_id: entry,
      next_run_at: new Date().toISOString(),
      context: { resume_after_hours: wf.resume_after_hours ?? null },
    });
    if (error) {
      // 23505 = ya existe un run vivo para esta conv+workflow (índice único).
      if ((error as { code?: string }).code === '23505') return false;
      this.logger.error(`No se pudo iniciar el workflow ${wf.id}: ${error.message}`);
      return false;
    }
    this.logger.log(`Workflow ${wf.id} iniciado para conv ${conversationId}`);
    return true;
  }

  // ===========================================================================
  //  CRON: drena runs vencidos + reanuda pausados
  // ===========================================================================

  async processDueRuns(limit = RUN_BATCH): Promise<number> {
    await this.resumePaused();

    const nowIso = new Date().toISOString();
    const staleIso = new Date(Date.now() - LOCK_STALE_MS).toISOString();
    const { data: due } = await this.supabase.admin
      .from('workflow_runs')
      .select('id, organization_id, workflow_id, conversation_id, status, current_node_id, next_run_at, context')
      .eq('status', 'active')
      .not('next_run_at', 'is', null)
      .lte('next_run_at', nowIso)
      .or(`locked_at.is.null,locked_at.lt.${staleIso}`)
      .order('next_run_at', { ascending: true })
      .limit(limit);

    if (!due || due.length === 0) return 0;

    let handled = 0;
    for (const run of due as RunRow[]) {
      // Lock atómico.
      const { data: locked } = await this.supabase.admin
        .from('workflow_runs')
        .update({ locked_at: nowIso })
        .eq('id', run.id)
        .eq('status', 'active')
        .or(`locked_at.is.null,locked_at.lt.${staleIso}`)
        .select('id')
        .maybeSingle();
      if (!locked) continue;

      try {
        await this.processRun(run);
        handled++;
      } catch (err) {
        this.logger.error(`Error en run ${run.id}: ${String(err)}`);
        await this.supabase.admin
          .from('workflow_runs')
          .update({ status: 'failed', last_error: String(err), locked_at: null })
          .eq('id', run.id);
      }
    }
    return handled;
  }

  /** Reanuda runs pausados cuyo lead lleva en silencio >= resume_after_hours. */
  private async resumePaused(): Promise<void> {
    const { data: paused } = await this.supabase.admin
      .from('workflow_runs')
      .select('id, conversation_id, context')
      .eq('status', 'paused')
      .limit(50);
    if (!paused || paused.length === 0) return;

    for (const run of paused as RunRow[]) {
      const hours = Number(run.context?.resume_after_hours ?? 0);
      if (!hours || hours <= 0) continue;
      const { data: conv } = await this.supabase.admin
        .from('conversations')
        .select('last_inbound_at, followups_paused')
        .eq('id', run.conversation_id)
        .maybeSingle();
      if (!conv || conv.followups_paused) continue;
      const lastIn = conv.last_inbound_at ? new Date(conv.last_inbound_at as string).getTime() : 0;
      if (!lastIn) continue;
      if (Date.now() - lastIn >= hours * 3600_000) {
        await this.supabase.admin
          .from('workflow_runs')
          .update({ status: 'active', next_run_at: new Date().toISOString(), locked_at: null })
          .eq('id', run.id)
          .eq('status', 'paused');
      }
    }
  }

  // ===========================================================================
  //  EJECUCIÓN DE UN RUN
  // ===========================================================================

  private async processRun(run: RunRow): Promise<void> {
    const wf = await this.getWorkflow(run.organization_id, run.workflow_id);
    if (!wf || !wf.is_active) {
      await this.finish(run.id, 'stopped');
      return;
    }
    const def = normalizeDefinition(wf.definition);

    // Si el lead ya agendó/está pausado por GHL, no seguimos persiguiéndolo.
    const conv = await this.loadConversation(run.conversation_id);
    if (!conv) {
      await this.finish(run.id, 'stopped');
      return;
    }
    if (conv.row.followups_paused) {
      await this.setStatus(run.id, 'paused');
      return;
    }

    let node = getNode(def, run.current_node_id);
    let steps = 0;

    while (node && steps++ < MAX_STEPS) {
      switch (node.type) {
        case 'start': {
          node = this.nextNode(def, node.id);
          break;
        }
        case 'message': {
          const text = renderMessage(
            node.data?.text ?? '',
            resolveVariables({ conversation: conv.row, lead: conv.lead }),
          );
          if (text) {
            await this.messaging.enqueueWorkflowSend({
              orgId: run.organization_id,
              conversationId: run.conversation_id,
              content: text,
            });
          }
          node = this.nextNode(def, node.id);
          break;
        }
        case 'ai_message': {
          // La IA redacta el mensaje según la indicación del negocio, con el
          // agente del workflow (o el que atiende el chat) y todo el historial.
          // Así cada lead recibe algo distinto y pertinente, no un texto fijo.
          const instruction = (node.data?.instruction ?? '').trim();
          if (instruction) {
            try {
              const bubbles = await this.setter.composeMessage(
                run.organization_id,
                run.conversation_id,
                instruction,
                { agentId: (wf.agent_id as string | null) ?? null, contactName: conv.row.contact_name as string | null },
              );
              for (const b of bubbles) {
                if (!b.content && !b.media) continue;
                const res = await this.messaging.enqueueWorkflowSend({
                  orgId: run.organization_id,
                  conversationId: run.conversation_id,
                  content: b.content,
                  mediaId: b.media?.id ?? null,
                });
                if (res.skipped) {
                  this.logger.warn(`Workflow ${run.workflow_id}: mensaje con IA no enviado (${res.skipped})`);
                  break;
                }
              }
              if (bubbles.length === 0) {
                this.logger.log(`Workflow ${run.workflow_id}: la IA decidió no escribir (conv ${run.conversation_id})`);
              }
            } catch (err) {
              this.logger.error(`Workflow ${run.workflow_id}: no se pudo redactar el mensaje con IA: ${String(err)}`);
            }
          }
          node = this.nextNode(def, node.id);
          break;
        }
        case 'pause_ai': {
          // Una persona toma el chat: la IA deja de contestar (y de hacer
          // seguimientos si así se indica). Equivale a la orden "pausar" del
          // webhook de control, pero sin depender de que el CRM tenga el contacto.
          const update: Record<string, unknown> = { ai_enabled: false, respond_after: null, next_followup_at: null };
          if (node.data?.pause_followups) update.followups_paused = true;
          await this.supabase.admin.from('conversations').update(update).eq('id', run.conversation_id);
          if (node.data?.set_stage) await this.applyStop(run.conversation_id, { ...node, data: { set_stage: node.data.set_stage } });
          this.logger.log(`Workflow ${run.workflow_id}: IA pausada en la conversación ${run.conversation_id}`);
          node = this.nextNode(def, node.id);
          break;
        }
        case 'send_media': {
          const mediaId = node.data?.media_id?.trim();
          if (mediaId) {
            const text = renderMessage(
              node.data?.text ?? '',
              resolveVariables({ conversation: conv.row, lead: conv.lead }),
            );
            const res = await this.messaging.enqueueWorkflowSend({
              orgId: run.organization_id,
              conversationId: run.conversation_id,
              content: text,
              mediaId,
            });
            if (res.skipped) {
              this.logger.warn(`Workflow ${run.workflow_id}: archivo ${mediaId} no enviado (${res.skipped})`);
            }
          }
          node = this.nextNode(def, node.id);
          break;
        }
        case 'wait': {
          const ms = waitMs(node.data?.amount, node.data?.unit);
          const target = this.nextNodeId(def, node.id);
          if (!target) {
            await this.finish(run.id, 'completed');
            return;
          }
          await this.schedule(run.id, target, Date.now() + ms);
          return;
        }
        case 'wait_reply': {
          // Espera condicional: sale por "yes" en cuanto el lead responde (el
          // inbound despierta el run: ver MessagingService.pauseWorkflowRuns) o
          // por "no" al vencer el tiempo máximo.
          const since = run.context?.wait_reply_since as string | undefined;
          const deadline = Number(run.context?.wait_reply_deadline ?? 0);
          if (!since || !deadline) {
            const ms = waitMs(node.data?.amount, node.data?.unit);
            const now = Date.now();
            await this.schedule(run.id, node.id, now + ms, {
              ...run.context,
              waiting_reply: true,
              wait_reply_since: new Date(now).toISOString(),
              wait_reply_deadline: now + ms,
            });
            return;
          }
          const lastIn = conv.row.last_inbound_at
            ? new Date(conv.row.last_inbound_at as string).getTime()
            : 0;
          const replied = lastIn > new Date(since).getTime();
          const expired = Date.now() >= deadline;
          if (!replied && !expired) {
            // Despertar espurio: seguimos esperando hasta el plazo.
            await this.schedule(run.id, node.id, deadline);
            return;
          }
          // Limpiamos el estado de espera y seguimos por la rama que toque.
          const { waiting_reply: _w, wait_reply_since: _s, wait_reply_deadline: _d, ...rest } =
            run.context ?? {};
          void _w;
          void _s;
          void _d;
          run.context = rest;
          await this.supabase.admin
            .from('workflow_runs')
            .update({ context: rest })
            .eq('id', run.id);
          node = this.nextNode(def, node.id, replied ? 'yes' : 'no');
          break;
        }
        case 'if_replied': {
          const replied = hasReplied(conv.row);
          node = this.nextNode(def, node.id, replied ? 'yes' : 'no');
          break;
        }
        case 'if_stage': {
          const match = (conv.row.stage as string | null) === (node.data?.stage ?? '');
          node = this.nextNode(def, node.id, match ? 'yes' : 'no');
          break;
        }
        case 'stop': {
          await this.applyStop(run.conversation_id, node);
          await this.finish(run.id, 'stopped');
          return;
        }
        case 'ai_handoff': {
          // Retoma el agente elegido en el nodo; si no, el del workflow; si
          // tampoco, el que ya atendía la conversación.
          const agentId = (node.data?.agent_id || wf.agent_id || null) as string | null;
          if (agentId) {
            try {
              await this.agents.setConversationAgent(run.organization_id, run.conversation_id, agentId);
            } catch (err) {
              this.logger.warn(`Pasar a IA: agente ${agentId} no válido (${String(err)})`);
            }
          }
          // Un contacto silenciado no pasa a la IA: el flujo termina sin encenderla.
          if (await this.messaging.isConversationSilenced(run.organization_id, run.conversation_id)) {
            this.logger.log(`Pasar a IA: contacto silenciado, la IA sigue apagada (conv ${run.conversation_id})`);
            await this.finish(run.id, 'completed');
            return;
          }
          await this.supabase.admin
            .from('conversations')
            .update({ ai_enabled: true })
            .eq('id', run.conversation_id);
          // Si el lead ya escribió y nadie le contestó, la IA le responde ahora.
          await this.messaging.respondIfLeadWaiting(run.conversation_id);
          await this.finish(run.id, 'completed');
          return;
        }
        case 'webhook': {
          await this.sendWebhook(run, node, conv);
          node = this.nextNode(def, node.id);
          break;
        }
        default: {
          node = this.nextNode(def, node.id);
        }
      }
    }

    // Sin más nodos (o tope de pasos): terminamos.
    await this.finish(run.id, 'completed');
  }

  /**
   * Nodo "Enviar webhook": hace POST a una URL externa con la información del
   * lead/conversación del flujo. Best-effort (nunca rompe el run) y con auditoría
   * en `outbound_events`. Admite un cuerpo JSON personalizado con variables.
   */
  private async sendWebhook(
    run: RunRow,
    node: WorkflowNode,
    conv: { row: Record<string, unknown>; lead: Record<string, unknown> | null },
  ): Promise<void> {
    const url = safeWebhookUrlOrNull((node.data?.url ?? '').trim());
    if (!url) {
      this.logger.warn(
        `Nodo webhook sin URL válida (workflow run ${run.id}); se omite y continúa.`,
      );
      return;
    }

    const vars = resolveVariables({ conversation: conv.row, lead: conv.lead });
    let payload: Record<string, unknown>;
    const bodyTpl = (node.data?.body ?? '').trim();
    if (bodyTpl) {
      const rendered = renderMessage(bodyTpl, vars);
      try {
        const parsed: unknown = JSON.parse(rendered);
        payload =
          parsed && typeof parsed === 'object'
            ? (parsed as Record<string, unknown>)
            : { body: parsed };
      } catch {
        payload = { body: rendered };
      }
    } else {
      // Payload por defecto: datos del lead + contacto de esta conversación.
      payload = {
        event: 'workflow_webhook',
        conversation_id: run.conversation_id,
        lead: {
          name: conv.lead?.name ?? conv.row.contact_name ?? null,
          phone: conv.lead?.phone ?? conv.row.contact_handle ?? null,
          email: conv.lead?.email ?? null,
          source: conv.lead?.source ?? conv.row.source ?? null,
          campaign: conv.lead?.campaign ?? conv.row.campaign ?? null,
          fields: conv.lead?.fields ?? {},
        },
        stage: conv.row.stage ?? null,
        sent_at: new Date().toISOString(),
      };
    }

    const method = (node.data?.method ?? 'POST').toUpperCase();
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    // Headers personalizados (JSON), con variables del lead permitidas en los valores.
    const headersTpl = (node.data?.headers ?? '').trim();
    if (headersTpl) {
      try {
        const parsed: unknown = JSON.parse(renderMessage(headersTpl, vars));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === 'string' && k.trim()) headers[k.trim().toLowerCase()] = v;
          }
        }
      } catch {
        this.logger.warn(`Nodo webhook con headers JSON inválidos (run ${run.id}); se ignoran.`);
      }
    }
    const authToken = (node.data?.auth_token ?? '').trim();
    if (authToken) headers.authorization = `Bearer ${authToken}`;

    let status = 'sent';
    const response: Record<string, unknown> = {};
    try {
      const res = await fetch(url, {
        method,
        headers,
        // GET no admite body; el resto envían el payload JSON.
        ...(method === 'GET' ? {} : { body: JSON.stringify(payload) }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      response.http_status = res.status;
      if (!res.ok) {
        status = 'failed';
        response.body = (await res.text().catch(() => '')).slice(0, 500);
      }
    } catch (err) {
      status = 'failed';
      response.error = String(err);
    }

    try {
      await this.supabase.admin.from('outbound_events').insert({
        organization_id: run.organization_id,
        conversation_id: run.conversation_id,
        kind: 'workflow_webhook',
        target_url: url,
        status,
        request: payload,
        response,
      });
    } catch {
      /* la auditoría es best-effort */
    }

    if (status === 'failed') {
      this.logger.warn(
        `Webhook de workflow falló (run ${run.id}): ${JSON.stringify(response)}`,
      );
    }
  }

  private async applyStop(conversationId: string, node: WorkflowNode): Promise<void> {
    const update: Record<string, unknown> = {};
    if (node.data?.pause_followups) update.followups_paused = true;
    if (node.data?.set_stage) update.stage = node.data.set_stage;
    if (Object.keys(update).length === 0) return;
    await this.supabase.admin.from('conversations').update(update).eq('id', conversationId);
  }

  // ---- helpers de estado ----

  private async schedule(
    runId: string,
    currentNodeId: string,
    at: number,
    context?: Record<string, unknown>,
  ): Promise<void> {
    await this.supabase.admin
      .from('workflow_runs')
      .update({
        current_node_id: currentNodeId,
        next_run_at: new Date(at).toISOString(),
        locked_at: null,
        updated_at: new Date().toISOString(),
        ...(context ? { context } : {}),
      })
      .eq('id', runId);
  }

  private async finish(runId: string, status: 'completed' | 'stopped' | 'failed'): Promise<void> {
    await this.supabase.admin
      .from('workflow_runs')
      .update({ status, next_run_at: null, locked_at: null, updated_at: new Date().toISOString() })
      .eq('id', runId);
  }

  private async setStatus(runId: string, status: string): Promise<void> {
    await this.supabase.admin
      .from('workflow_runs')
      .update({ status, locked_at: null, updated_at: new Date().toISOString() })
      .eq('id', runId);
  }

  // ---- helpers de grafo ----

  private nextNode(
    def: WorkflowDefinition,
    fromId: string,
    handle?: string,
  ): WorkflowNode | null {
    const id = this.nextNodeId(def, fromId, handle);
    return id ? getNode(def, id) : null;
  }

  private nextNodeId(def: WorkflowDefinition, fromId: string, handle?: string): string | null {
    const edges = def.edges.filter((e) => e.source === fromId);
    if (edges.length === 0) return null;
    if (handle !== undefined) {
      const match = edges.find((e) => (e.sourceHandle ?? 'yes') === handle);
      return match?.target ?? null;
    }
    return edges[0].target ?? null;
  }

  private async getWorkflow(orgId: string, id: string): Promise<WorkflowRow | null> {
    try {
      return await this.workflows.get(orgId, id);
    } catch {
      return null;
    }
  }

  private async loadConversation(id: string) {
    const { data: row } = await this.supabase.admin
      .from('conversations')
      .select(
        'id, contact_name, contact_handle, stage, source, campaign, last_inbound_at, last_outbound_at, followups_paused',
      )
      .eq('id', id)
      .maybeSingle();
    if (!row) return null;
    const { data: lead } = await this.supabase.admin
      .from('leads')
      .select('name, phone, email, source, campaign, fields')
      .eq('conversation_id', id)
      .maybeSingle();
    return { row: row as Record<string, unknown>, lead: (lead as Record<string, unknown>) ?? null };
  }
}

// =============================================================================
//  Utilidades puras
// =============================================================================

function normalizeDefinition(def: unknown): WorkflowDefinition {
  const d = (def as WorkflowDefinition) ?? { nodes: [], edges: [] };
  return { nodes: Array.isArray(d.nodes) ? d.nodes : [], edges: Array.isArray(d.edges) ? d.edges : [] };
}

function getNode(def: WorkflowDefinition, id: string | null): WorkflowNode | null {
  if (!id) return null;
  return def.nodes.find((n) => n.id === id) ?? null;
}

/** Nodo de entrada: el 'start', o el primero sin aristas entrantes. */
function entryNodeId(def: WorkflowDefinition): string | null {
  const start = def.nodes.find((n) => n.type === 'start');
  if (start) return start.id;
  const targets = new Set(def.edges.map((e) => e.target));
  const root = def.nodes.find((n) => !targets.has(n.id));
  return root?.id ?? def.nodes[0]?.id ?? null;
}

function waitMs(amount?: number, unit?: string): number {
  const n = Math.max(0, Number(amount ?? 0));
  const mult = unit === 'days' ? 86_400_000 : unit === 'hours' ? 3_600_000 : 60_000;
  return n * mult;
}

/** ¿El último mensaje del lead es más nuevo que nuestro último envío? */
function hasReplied(conv: Record<string, unknown>): boolean {
  const inAt = conv.last_inbound_at ? new Date(conv.last_inbound_at as string).getTime() : 0;
  const outAt = conv.last_outbound_at ? new Date(conv.last_outbound_at as string).getTime() : 0;
  return inAt > outAt;
}
