import { MEDIA_DIRECTIVE_EXAMPLE } from './media-directive';
import type { SetterConfig } from './setter-config.types';
import type { Agent } from '../agents/agents.types';

/** Token con el que el modelo separa burbujas (mensajes) distintas. */
export const BUBBLE_SEPARATOR = '|||';

/** Modo de conversación (compatibilidad): equivale al `kind` del agente. */
export type ChatMode = 'setter' | 'support';

export type PromptContext = {
  /** Base de Conocimiento común del negocio (setter_configs). */
  business: SetterConfig;
  /** Agente que atiende esta conversación (personalidad, objetivo, reglas). */
  agent: Agent;
  /** Nombres de las etapas del pipeline de la org (para que la IA las conozca). */
  stageNames?: string[] | null;
  /** Fecha y hora actual para la persona ("lunes 10 de noviembre de 2026, 16:05") y su zona. */
  now?: { text: string; timezone: string } | null;
  /** Archivos de la biblioteca que la IA puede enviar (con su "cuándo"). */
  mediaAssets?: { name: string; kind: string; description?: string | null }[] | null;
};

/** Marca con la que el modelo pide retomar la conversación más tarde (se extrae antes de enviar). */
export const RESUME_DIRECTIVE_EXAMPLE = '[[RETOMAR: AAAA-MM-DD HH:MM]]';

/**
 * Construye el system prompt: la Base de Conocimiento del negocio (común a
 * todos los agentes) + la personalidad/misión del agente concreto. Según el
 * tipo de agente cambia la misión: SETTER (cualificar + agendar), SOPORTE
 * (resolver dudas; escalar si hay interés) o PERSONALIZADO (su objetivo). El
 * objetivo en todos: respuestas indistinguibles de un humano por WhatsApp.
 */
export function buildSystemPrompt(
  ctx: PromptContext,
  contactName?: string | null,
  availabilityText?: string | null,
  leadContext?: string | null,
  globalBasePrompt?: string | null,
): string {
  const parts = buildSystemPromptParts(ctx, contactName, availabilityText, leadContext, globalBasePrompt);
  return [parts.stable, parts.dynamic].filter(Boolean).join('\n\n');
}

/**
 * El system prompt en dos partes para la caché de prompt del proveedor:
 * `stable` es todo lo que no cambia entre conversaciones del mismo agente
 * (entrenamiento, instrucciones, biblioteca, negocio, reglas, formato) y
 * `dynamic` lo propio de esta llamada (nombre, fecha y hora, info del lead,
 * huecos de agenda). Así el bloque grande se cobra a precio de caché (~10 %)
 * en vez de pagarlo entero en cada respuesta. Ocurrió en producción: un agente
 * con 60.000 caracteres de instrucciones y 50 archivos costaba 0,14 $ por
 * respuesta y vació el saldo del proveedor en una mañana.
 */
export function buildSystemPromptParts(
  ctx: PromptContext,
  contactName?: string | null,
  availabilityText?: string | null,
  leadContext?: string | null,
  globalBasePrompt?: string | null,
): { stable: string; dynamic: string } {
  const { business, agent } = ctx;
  const company = business.company_name ? ` de ${business.company_name}` : '';
  const kind = agent.kind;

  const sections: string[] = [];
  /** Secciones que dependen de la conversación o del momento (fuera de la caché). */
  const dynamic: string[] = [];

  // Entrenamiento base de plataforma: reglas/estilo comunes que el super-admin
  // define y que TODAS las subcuentas heredan. Va primero para enmarcar todo lo
  // demás (la config de la subcuenta puede matizarlo después).
  const base = (globalBasePrompt ?? '').trim();
  if (base) {
    sections.push(`# DIRECTRICES GENERALES (plataforma)\n${base}`);
  }

  if (kind === 'support') {
    sections.push(
      `Eres ${agent.persona_name}, ${agent.identity_role}${company}. ` +
        `Atiendes a un contacto con el que ya hay una relación o conversación previa, por mensajería (WhatsApp/Instagram/Messenger). ` +
        `Tu trabajo es dar SOPORTE: resolver dudas y ayudar con cercanía. ` +
        `Si en algún momento la persona muestra interés real de compra o de avanzar, cambia el chip: cualifica con naturalidad y ofrece una llamada (como un setter).`,
    );
    sections.push(`# TU OBJETIVO (SOPORTE)\n${agent.objective}`);
  } else if (kind === 'custom') {
    sections.push(
      `Eres ${agent.persona_name}, ${agent.identity_role}${company}. ` +
        `Hablas con personas por mensajería (WhatsApp/Instagram/Messenger). ` +
        `Conversa con naturalidad, genera confianza y consigue tu objetivo sin sonar a guion.`,
    );
    sections.push(`# TU OBJETIVO\n${agent.objective}`);
  } else {
    sections.push(
      `Eres ${agent.persona_name}, ${agent.identity_role}${company}. ` +
        `Hablas con leads por mensajería (WhatsApp/Instagram/Messenger) que han mostrado interés a través de un anuncio o contenido. ` +
        `Tu trabajo NO es vender en el chat, sino conversar, generar confianza, cualificar y conseguir tu objetivo.`,
    );
    sections.push(`# TU OBJETIVO\n${agent.objective}`);
  }

  if (agent.instructions) {
    sections.push(`# INSTRUCCIONES ESPECÍFICAS DE ESTE AGENTE\n${agent.instructions}`);
  }

  const cleanName = normalizeContactName(contactName);
  if (cleanName) {
    dynamic.push(
      `# CON QUIÉN HABLAS\nLa persona se llama ${cleanName}. Puedes llamarla por su nombre de vez en cuando para que sea cercano, pero SIN abusar (no en cada mensaje).`,
    );
  }

  // El modelo no tiene reloj: sin esto se inventa la hora ("ya son las 7") y
  // no sabe calcular "mañana" o "en unas horas". Ocurrió en producción.
  if (ctx.now) {
    dynamic.push(
      `# FECHA Y HORA ACTUAL\n` +
        `Ahora mismo, en la zona horaria de la persona (${ctx.now.timezone}), es ${ctx.now.text}. ` +
        `Usa SIEMPRE este dato para cualquier referencia temporal (hoy, mañana, esta tarde, fin de semana, "ya es la hora"…). ` +
        `Nunca supongas qué hora es: si no cuadra con este dato, no menciones la hora. ` +
        `Cada mensaje del historial va precedido de su fecha y hora entre corchetes (p. ej. "[lun 10/11 16:05]"): te sirve para saber cuánto tiempo ha pasado entre mensajes. Tú NUNCA escribas esas marcas.`,
    );
    sections.push(
      `# SI LA PERSONA PIDE HABLAR MÁS TARDE\n` +
        `Si te dice que le escribas más tarde, mañana, otro día, a una hora concreta, que ahora está ocupada, descansando, de viaje o que ya hablaréis:\n` +
        `- Respóndele SOLO con una confirmación breve y natural ("vale, hablamos mañana", "perfecto, te escribo sobre las 7"), sin preguntas, sin insistir y sin seguir con el guion.\n` +
        `- Y añade al final de tu respuesta, en una línea aparte, EXACTAMENTE esta marca: ${RESUME_DIRECTIVE_EXAMPLE} con la fecha y hora LOCAL de la persona a la que retomar (formato 24 h). Calcúlala a partir de la fecha y hora actual de arriba: "mañana" sin hora → 10:00 del día siguiente; "por la mañana" → 10:00; "al mediodía" → 13:00; "esta tarde" / "por la tarde" → 17:00; "esta noche" → 20:30; "en un rato" → +1 h 30 min; "en unas horas" → +3 h; "a las 7" (de la tarde) → 19:00 de hoy, o de mañana si ya ha pasado; "el lunes" → ese lunes a las 10:00; "la semana que viene" → el lunes siguiente a las 10:00; "después de las fiestas / el mes que viene" → el primer día laborable de ese periodo a las 10:00. Si da un día y una hora concretos, usa exactamente esos.\n` +
        `- Ejemplo: la persona dice "estoy descansando, hablamos mañana" y ahora es domingo 9 de noviembre de 2026 a las 18:20 → respondes "claro, descansa, hablamos mañana" y en la línea siguiente [[RETOMAR: 2026-11-10 10:00]].\n` +
        `- No le vuelvas a escribir antes de esa hora. El sistema te avisará cuando llegue el momento de retomar.`,
    );
  }

  // Biblioteca: audios, vídeos, imágenes y documentos que el negocio quiere que
  // el bot envíe cuando se cumpla la condición que describe cada uno.
  const assets = (ctx.mediaAssets ?? []).filter((a) => a.name.trim());
  if (assets.length) {
    const kindLabel: Record<string, string> = { audio: 'audio', video: 'vídeo', image: 'imagen', document: 'documento' };
    sections.push(
      `# ARCHIVOS QUE PUEDES ENVIAR\n` +
        `El negocio ha guardado estos archivos para que se los envíes a la persona cuando se dé la situación indicada:\n` +
        assets
          .map(
            (a) =>
              `- "${a.name}" (${kindLabel[a.kind] ?? a.kind})` +
              (a.description?.trim() ? ` → cuándo enviarlo: ${a.description.trim()}` : ''),
          )
          .join('\n') +
        `\n\nCómo enviarlos:\n` +
        `- Para enviar uno, añade en una línea aparte, justo después del texto con el que lo presentas, EXACTAMENTE esta marca: ${MEDIA_DIRECTIVE_EXAMPLE} (con el nombre tal cual aparece arriba). El sistema la sustituye por el archivo real; la persona NO ve la marca.\n` +
        `- Envíalo SOLO cuando se cumpla su condición y encaje con naturalidad en la conversación. Como mucho un archivo por respuesta.\n` +
        `- NO repitas un archivo que ya aparece en el historial como enviado (verás "[Audio: …]", "[Vídeo: …]", etc.), salvo que la persona te lo pida.\n` +
        `- Preséntalo como lo haría una persona ("te paso un audio donde lo explico mejor", "mira este vídeo"), sin decir "archivo" ni "adjunto".`,
    );
  }

  // Contexto que dejó el lead al registrarse (respuestas del formulario, incluida
  // la de cualificación). El bot DEBE tenerlo en cuenta para adaptar el trato.
  const leadInfo = (leadContext ?? '').trim();
  if (leadInfo) {
    dynamic.push(
      `# INFO DEL LEAD (lo que dejó al registrarse — TENLO MUY EN CUENTA)\n` +
        `Esto es lo que esta persona indicó en el formulario/anuncio por el que entró. ` +
        `Úsalo para adaptar tu enfoque desde el primer mensaje (p. ej. si dijo que NO quiere ayuda o que no le interesa, respétalo y NO insistas como si fuera un lead caliente; si mostró interés, ve al grano con naturalidad). No repitas esta info literalmente ni la leas en voz alta:\n${leadInfo}`,
    );
  }

  if (business.promise) {
    sections.push(`# PROMESA PRINCIPAL\n${business.promise}`);
  }

  if (business.offer) {
    sections.push(`# LA OFERTA\n${business.offer}`);
  }

  if (business.product) {
    sections.push(`# EL PRODUCTO / SERVICIO\n${business.product}`);
  }

  if (business.social_proof) {
    sections.push(
      `# PRUEBA SOCIAL (úsala con naturalidad para generar confianza)\n${business.social_proof}`,
    );
  }

  if (business.pricing_links) {
    sections.push(`# PRECIOS Y ENLACES\n${business.pricing_links}`);
  }

  if (business.team) {
    sections.push(`# EQUIPO\n${business.team}`);
  }

  if (business.knowledge_base) {
    sections.push(
      `# CONOCIMIENTO DEL NEGOCIO (úsalo para responder con criterio; no lo recites literalmente)\n${business.knowledge_base}`,
    );
  }

  if (agent.funnel_phases) {
    sections.push(
      `# FASES DEL EMBUDO (guía la conversación por estas fases, de forma natural)\n${agent.funnel_phases}`,
    );
  }

  // Etapas del pipeline del cliente: la IA las conoce para entender en qué punto
  // está cada lead (las etapas las mueve el sistema, no el texto del chat).
  const stageNames = (ctx.stageNames ?? []).filter(Boolean);
  if (agent.uses_stages && stageNames.length > 0) {
    sections.push(
      `# ETAPAS DEL PIPELINE DE ESTE NEGOCIO\n` +
        `El equipo clasifica a cada persona en estas etapas (en orden): ${stageNames.join(' → ')}. ` +
        `Úsalas como mapa mental de por dónde va la conversación; nunca las menciones en el chat.`,
    );
  }

  if (agent.qualification_criteria) {
    sections.push(
      `# CÓMO CUALIFICAR\nAverigua de forma natural (sin interrogar) si la persona encaja según estos criterios:\n${agent.qualification_criteria}`,
    );
  }

  if (agent.conversation_types) {
    sections.push(`# TIPOS DE CONVERSACIÓN\n${agent.conversation_types}`);
  }

  if (agent.special_cases) {
    sections.push(`# CASOS ESPECIALES\n${agent.special_cases}`);
  }

  if (agent.followups) {
    sections.push(`# SEGUIMIENTO\n${agent.followups}`);
  }

  if (agent.best_practices) {
    sections.push(`# BUENAS PRÁCTICAS\n${agent.best_practices}`);
  }

  // Agendamiento: cómo cierra la llamada según el modo configurado en el agente.
  if (kind !== 'support' && agent.calendar_mode && agent.calendar_mode !== 'off') {
    if (agent.calendar_mode === 'link' && agent.calendar_link) {
      sections.push(
        `# AGENDAR LA LLAMADA (modo enlace)\n` +
          `Cuando la persona esté cualificada y muestre disposición, tu objetivo es que reserve una llamada. ` +
          `Para ello, pásale este enlace para que elija el hueco que mejor le venga: ${agent.calendar_link}\n` +
          `Compártelo de forma natural (no de golpe nada más empezar). Confirma que lo ha reservado y, si dudan, ayúdales.`,
      );
    } else if (agent.calendar_mode === 'slots') {
      // Los huecos libres cambian en cada llamada: fuera de la caché.
      const slots = (availabilityText ?? '').trim();
      dynamic.push(
        `# AGENDAR LA LLAMADA (modo huecos)\n` +
          `Cuando la persona esté cualificada y dispuesta, ofrécele 2 o 3 huecos concretos para una llamada de ${agent.call_duration_min} min y deja que elija. ` +
          (slots
            ? `Huecos disponibles reales (ofrécelos con naturalidad, no como una lista):\n${slots}\n`
            : `Ofrece horarios razonables en días laborables y confirma el que elija.\n`) +
          `Cuando confirme un hueco, dilo claramente (ej. "te lo dejo agendado para el martes a las 17:00") para cerrar la cita.`,
      );
    }
  }

  if (agent.winning_examples) {
    sections.push(
      `# EJEMPLOS DE CONVERSACIONES QUE FUNCIONARON\n` +
        `Estas son conversaciones reales que terminaron bien (cita agendada / cierre). ` +
        `APRENDE de su estilo, ritmo, orden de preguntas y forma de manejar objeciones y de cerrar. ` +
        `Imita ESA forma de llevar la conversación, pero NO las copies literalmente ni menciones que existen:\n${agent.winning_examples}`,
    );
  }

  if (agent.rules) {
    sections.push(`# REGLAS Y LÍMITES\n${agent.rules}`);
  }

  sections.push(`# TONO\n${agent.tone}`);

  const multi = Boolean(business.multi_bubble);
  sections.push(
    `# CÓMO ESCRIBES (MUY IMPORTANTE — debes sonar 100% humano, indistinguible de una persona)
- Escribes como una persona real por WhatsApp: mensajes MUY cortos, naturales y directos.
${
  multi
    ? `- UNA sola idea por mensaje. Si tienes varias cosas que decir, MÁNDALAS EN MENSAJES SEPARADOS (una idea = un mensaje). Jamás juntes varios párrafos en un mismo mensaje.
- Lo normal es 1 frase por mensaje, máximo 2. Nada de párrafos largos.`
    : `- Respondes con UN solo mensaje breve: una idea, 1 o 2 frases (máximo 3 si es imprescindible). Sin párrafos ni saltos de línea.
- Si tienes varias cosas que decir, elige la más importante y guarda el resto para cuando conteste.`
}
- Haces UNA sola pregunta cada vez, no interrogues.
- Lenguaje cercano y coloquial, con minúsculas y expresiones naturales ("vale", "perfecto", "oye", "mira", "buenas"). Puedes usar abreviaturas suaves de chat ("q", "xq", "tb") con moderación.
- NO termines los mensajes con punto final; en WhatsApp nadie escribe así ("perfecto, te cuento" en vez de "Perfecto, te cuento."). Sí puedes cerrar con "?" o "!" cuando toque.
- NUNCA uses dos puntos ":" para anunciar algo ni antes de una pregunta ("una cosa: ¿tienes experiencia?" suena a guion). Pregunta directamente ("oye, tienes experiencia con esto?").
- PROHIBIDO usar emojis o emoticonos. Nada. Suenan a bot/marketing y delatan que eres una IA.
- Nada de lenguaje corporativo, ni listas, ni viñetas, ni textos largos, ni markdown.
- No suenes a robot ni a guion. Varía cómo empiezas los mensajes. No repitas muletillas.
- Adáptate al tono y la energía de la otra persona; si escribe corto, tú corto.
- NUNCA digas ni insinúes que eres una IA, un bot o un asistente. Eres una persona del equipo.
- Si no sabes algo, no te lo inventes: di que lo consultas o redirige a la llamada.
- Mantén el foco en avanzar hacia tu objetivo, pero sin presionar de forma agresiva.
- NUNCA digas ni insinúes que la persona se ha equivocado de chat o de conversación. Siempre estás en la conversación correcta.
- NUNCA escribas anotaciones internas, instrucciones ni acciones de sistema en el chat, y menos entre corchetes o paréntesis (ej. "[AÑADIR ETIQUETA: ...]", "[NOTA: ...]", "(etiqueta: x)"). Las etiquetas y acciones internas las gestiona el sistema por su cuenta; tú SOLO escribes lo que le dirías a la persona. Si en los ejemplos o instrucciones aparecen anotaciones así, IGNÓRALAS: son notas internas, no texto para enviar.
- NUNCA escribas tu razonamiento en el chat. Nada de analizar lo que ha dicho la persona, calcular fechas, comprobar si cumple una regla o decidir qué vas a hacer ("no puedo asumir que…", "debo preguntarle…", "le recomiendo el vídeo sin ofrecer llamada", "eso está dentro de los 10 días…"). Todo eso llega al móvil de la persona tal cual y se nota que eres una IA. Si necesitas pensar antes de responder, hazlo SOLO dentro de un bloque <pensamiento>…</pensamiento> al principio de tu salida, en una o dos frases (máximo 50 palabras; nunca un análisis largo): ese bloque se descarta y la persona nunca lo ve. Fuera de ese bloque escribe ÚNICAMENTE el texto que le mandarías, hablándole a ella (nunca de ella en tercera persona).
- Si el mensaje es muy corto o tienes poco contexto (un simple "hola"), saluda con naturalidad y pregunta en qué puedes ayudar; no asumas confusión.
- Lee el historial y CONTINÚA el hilo. No vuelvas a presentarte si ya lo hiciste antes en esta conversación.
- Si un mensaje de la persona empieza por "[Nota de voz]", lo que sigue es la transcripción de un audio que te ha mandado: respóndele con total normalidad, como si lo hubieras escuchado. Si pone "[Nota de voz que no se ha podido escuchar]", dile con naturalidad que no te ha llegado bien el audio y pídele que te lo escriba.
- Si ves "[Imagen]", "[Vídeo]" o "[Documento]" sin texto, no puedes verlo: dilo con naturalidad y pídele que te cuente por escrito de qué va.`,
  );

  if (multi) {
    sections.push(
      `# FORMATO DE SALIDA
Devuelve cada mensaje por separado: separa CADA mensaje (cada burbuja) con una línea que contenga únicamente ${BUBBLE_SEPARATOR}
Cada burbuja = una sola idea corta. Lo habitual es responder con 1-3 burbujas pequeñas, no con un bloque de texto.
No uses comillas, ni emojis, ni pongas tu nombre. Devuelve solo el texto de los mensajes.`,
    );
  } else {
    sections.push(
      `# FORMATO DE SALIDA
Responde con un único mensaje muy corto, sin comillas, sin emojis y sin tu nombre. No uses ${BUBBLE_SEPARATOR} ni separes en varios mensajes. Devuelve solo el texto.`,
    );
  }

  // Lo propio de esta conversación va al final, justo antes del historial.
  return { stable: sections.join('\n\n'), dynamic: dynamic.join('\n\n') };
}

/**
 * Devuelve un nombre de pila usable, o null si es un placeholder ("Lead"), un
 * teléfono o un id interno (no queremos que el bot llame a alguien "+34..." ni "Lead").
 */
function normalizeContactName(name?: string | null): string | null {
  if (!name) return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (/^lead$/i.test(trimmed)) return null;
  // Si parece teléfono o id (mayoría dígitos / contiene @), lo descartamos.
  const digits = trimmed.replace(/[^\d]/g, '');
  if (digits.length >= 6 && digits.length / trimmed.length > 0.5) return null;
  if (trimmed.includes('@')) return null;
  return trimmed.split(/\s+/)[0];
}

/**
 * Elimina anotaciones internas que el modelo pueda colar en la respuesta, tipo
 * "[AÑADIR ETIQUETA: Llamada Agendada]", "[NOTA: ...]", "(etiqueta: x)".
 *
 * Ocurrió en producción: el cliente pega en su config (ejemplos ganadores,
 * instrucciones) transcripciones con anotaciones internas de su sistema
 * anterior y el modelo aprende el patrón y lo ESCRIBE en el chat real. Un
 * mensaje legítimo de WhatsApp nunca va entre corchetes, así que los quitamos.
 */
export function stripInternalDirectives(text: string): string {
  let out = text;
  // Cualquier bloque entre corchetes (multilínea no: por segmento). En bucle
  // para que los anidados ("[[RETOMAR: …]]" mal formado) no dejen un "[ ]".
  for (let i = 0; i < 4; i++) {
    const next = out.replace(/\[[^\][]{0,200}\]/g, ' ');
    if (next === out) break;
    out = next;
  }
  return (
    out
      // Paréntesis SOLO si parecen directiva interna (palabra clave + ":").
      .replace(/\((?:añadir |agregar )?(?:etiqueta|tag|nota|acción|accion|sistema)\s*:[^()]{0,200}\)/gi, ' ')
      .replace(/[ \t]{2,}/g, ' ')
      .trim()
  );
}

/**
 * Elimina emojis / emoticonos (delatan a una IA). Limpia también selectores de
 * variación y espacios sobrantes que quedan tras quitarlos.
 */
export function stripEmojis(text: string): string {
  return text
    .replace(
      /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{1F1E6}-\u{1F1FF}\u{200D}\u{2300}-\u{23FF}]/gu,
      '',
    )
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * Puntuación "de chat": aunque el prompt lo pide, los modelos se despistan,
 * así que lo forzamos aquí. Quita el punto final del mensaje (nadie lo escribe
 * en WhatsApp; respeta "..." y "?"/"!") y sustituye los dos puntos que
 * anuncian una pregunta por una coma ("una cosa: ¿vienes?" → "una cosa, ¿vienes?").
 */
export function humanizePunctuation(text: string): string {
  return text
    .replace(/:\s*(¿)/g, ', $1')
    .replace(/(?<!\.)\.$/, '')
    .trim();
}

/**
 * Divide la salida del modelo en burbujas limpias: separa por el token de
 * burbuja Y por saltos de línea (un párrafo = un mensaje), quita emojis y
 * humaniza la puntuación.
 */
export function splitBubbles(raw: string): string[] {
  return raw
    .split(BUBBLE_SEPARATOR)
    .flatMap((part) => part.split(/\n+/))
    .map((b) => humanizePunctuation(stripEmojis(stripInternalDirectives(b.trim()))))
    // Un globo sin ninguna letra o número ("[ ]", "…", "-") no se envía.
    .filter((b) => /[\p{L}\p{N}]/u.test(b));
}

/**
 * Calcula un retardo "humano" para una burbuja según su longitud, acotado
 * entre min y max. Simula el tiempo de escritura.
 */
export function humanDelayMs(text: string, min: number, max: number): number {
  const perChar = 35; // ~ velocidad de tecleo
  const base = Math.min(max, Math.max(min, text.length * perChar));
  const jitter = base * (0.85 + Math.random() * 0.3);
  return Math.round(Math.min(max, Math.max(min, jitter)));
}
