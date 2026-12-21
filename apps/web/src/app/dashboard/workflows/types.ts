export type NodeKind =
  | "start"
  | "message"
  | "ai_message"
  | "send_media"
  | "pause_ai"
  | "wait"
  | "wait_reply"
  | "if_replied"
  | "if_stage"
  | "stop"
  | "ai_handoff"
  | "webhook";

export type WfNodeData = {
  kind: NodeKind;
  text?: string;
  /** Indicación para la IA en "Mensaje con IA". */
  instruction?: string;
  amount?: number;
  unit?: "minutes" | "hours" | "days";
  stage?: string;
  set_stage?: string;
  pause_followups?: boolean;
  url?: string;
  body?: string;
  method?: "POST" | "GET" | "PUT" | "PATCH";
  headers?: string;
  auth_token?: string;
  label?: string;
  /** Agente que toma el chat en "Pasar a IA" (vacío = el del workflow). */
  agent_id?: string;
  /** Archivo de la biblioteca en "Enviar archivo". */
  media_id?: string;
};

export type WfDefNode = {
  id: string;
  type: NodeKind;
  data?: Omit<WfNodeData, "kind">;
  position?: { x: number; y: number };
};

export type WfDefEdge = {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
};

export type WorkflowDefinition = { nodes: WfDefNode[]; edges: WfDefEdge[] };

export type Workflow = {
  id: string;
  name: string;
  trigger: "lead_created" | "conversation_created" | "manual" | "stage" | "webhook";
  trigger_config: Record<string, unknown>;
  is_active: boolean;
  /** Agente al que pertenece (null = genérico, vale para cualquier agente). */
  agent_id?: string | null;
  resume_after_hours: number | null;
  /** URL pública para el trigger "Recibe un webhook". */
  webhook_url?: string | null;
  definition: WorkflowDefinition;
  created_at: string;
  updated_at: string;
};

export const TRIGGER_LABEL: Record<Workflow["trigger"], string> = {
  lead_created: "Cuando entra un lead",
  conversation_created: "Cuando entra una conversación nueva",
  manual: "Manual",
  stage: "Al cambiar de estado",
  webhook: "Recibe un webhook",
};

