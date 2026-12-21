/**
 * Tipos del árbol de workflows (formato compatible con React Flow en el front).
 * La definición se guarda como JSON en `workflows.definition`.
 */

export type WorkflowTrigger =
  | 'lead_created'
  | 'conversation_created'
  | 'manual'
  | 'stage'
  /** Un CRM externo empuja el lead a la URL única del workflow. */
  | 'webhook';

export type NodeType =
  | 'start'
  | 'message'
  /** La IA redacta el mensaje a partir de una indicación (distinto para cada lead; puede adjuntar un archivo). */
  | 'ai_message'
  /** Envía un archivo de la biblioteca (audio, vídeo, imagen, documento) con texto opcional. */
  | 'send_media'
  /** Pausa la IA en la conversación (una persona toma el chat); opcionalmente también los seguimientos. */
  | 'pause_ai'
  | 'wait'
  /** Espera hasta que el lead responda o venza el tiempo máximo (2 salidas: yes/no). */
  | 'wait_reply'
  | 'if_replied'
  | 'if_stage'
  | 'stop'
  | 'ai_handoff'
  | 'webhook';

export type WaitUnit = 'minutes' | 'hours' | 'days';

/** Datos específicos de cada nodo (según su tipo). */
export type WorkflowNodeData = {
  /** message: texto a enviar (admite variables {{name}} / {name}). send_media: texto que acompaña al archivo. */
  text?: string;
  /** ai_message: indicación para la IA («pregúntale qué le está costando, distinto cada vez»). */
  instruction?: string;
  /** send_media: id del archivo de la biblioteca. */
  media_id?: string;
  /** wait / wait_reply: cantidad + unidad de espera (en wait_reply, tiempo máximo). */
  amount?: number;
  unit?: WaitUnit;
  /** if_stage: estado con el que comparar. */
  stage?: string;
  /** stop / pause_ai: cambiar de estado y/o pausar seguimientos. */
  set_stage?: string;
  pause_followups?: boolean;
  /** webhook: URL de salida (https) y cuerpo opcional (JSON con variables). */
  url?: string;
  body?: string;
  /** webhook: método HTTP (por defecto POST). */
  method?: 'POST' | 'GET' | 'PUT' | 'PATCH';
  /** webhook: headers extra como JSON (`{"x-api-key": "..."}`, admite variables). */
  headers?: string;
  /** webhook: si se define, se envía como `Authorization: Bearer <token>`. */
  auth_token?: string;
  /** ai_handoff: agente que retoma la conversación (vacío = el del workflow / el actual). */
  agent_id?: string;
  label?: string;
};

export type WorkflowNode = {
  id: string;
  type: NodeType;
  data?: WorkflowNodeData;
  position?: { x: number; y: number };
};

export type WorkflowEdge = {
  id: string;
  source: string;
  target: string;
  /** Rama de salida en nodos condicionales: 'yes' | 'no' (u otra etiqueta). */
  sourceHandle?: string | null;
};

export type WorkflowDefinition = {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
};
