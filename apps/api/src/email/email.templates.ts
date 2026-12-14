/**
 * Plantillas de correo transaccional. HTML sencillo (tablas + estilos inline)
 * para que se vea bien en Gmail/Outlook/Apple Mail. El texto plano se genera
 * automáticamente a partir del HTML.
 */

export type EmailTemplate = { subject: string; html: string };

const BRAND = 'Eneryeter';
const ACCENT = '#00a884';

function layout(title: string, bodyHtml: string, cta?: { label: string; url: string }): string {
  const button = cta
    ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:24px 0">
        <tr><td style="background:${ACCENT};border-radius:8px">
          <a href="${escapeAttr(cta.url)}" style="display:inline-block;padding:12px 22px;color:#ffffff;text-decoration:none;font-weight:600;font-family:Helvetica,Arial,sans-serif">${escapeHtml(cta.label)}</a>
        </td></tr></table>
        <p style="font-size:12px;color:#8a8a8a;word-break:break-all">Si el botón no funciona, copia este enlace en el navegador:<br>${escapeHtml(cta.url)}</p>`
    : '';
  return `<!doctype html><html lang="es"><body style="margin:0;background:#f3f4f6;padding:24px;font-family:Helvetica,Arial,sans-serif;color:#1f2937">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
    <table role="presentation" width="560" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:12px;padding:32px">
      <tr><td>
        <p style="margin:0 0 16px;font-size:13px;letter-spacing:.12em;text-transform:uppercase;color:#6b7280">${BRAND}</p>
        <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3">${escapeHtml(title)}</h1>
        <div style="font-size:15px;line-height:1.6">${bodyHtml}</div>
        ${button}
        <hr style="border:none;border-top:1px solid #e5e7eb;margin:28px 0 16px">
        <p style="margin:0;font-size:12px;color:#8a8a8a">Este correo se ha enviado automáticamente desde ${BRAND}. Si no esperabas recibirlo, puedes ignorarlo.</p>
      </td></tr>
    </table>
  </td></tr></table></body></html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function escapeAttr(s: string): string {
  return escapeHtml(s);
}
function p(text: string): string {
  return `<p style="margin:0 0 12px">${escapeHtml(text)}</p>`;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h1|h2|h3|tr|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// -----------------------------------------------------------------------------

/** Acceso a una cuenta nueva (cliente o agencia): enlace para fijar contraseña. */
export function welcomeAccess(params: {
  name?: string | null;
  organizationName: string;
  isAgency: boolean;
  setPasswordUrl: string;
  trialDays?: number | null;
}): EmailTemplate {
  const hi = params.name?.trim() ? `Hola ${params.name.trim()},` : 'Hola,';
  const trial = params.trialDays
    ? p(`Tienes ${params.trialDays} días de prueba. Durante ese tiempo puedes conectar tu WhatsApp o Instagram, configurar el agente y empezar a responder leads.`)
    : '';
  const agency = params.isAgency
    ? p('Tu cuenta es de agencia: desde "Mis subcuentas" podrás crear una cuenta para cada cliente, entrar en ella y ver su consumo.')
    : '';
  return {
    subject: `Tu acceso a ${BRAND} · ${params.organizationName}`,
    html: layout(
      `Ya tienes tu cuenta en ${BRAND}`,
      p(hi) +
        p(`Hemos creado la cuenta "${params.organizationName}". Para entrar, elige una contraseña con el botón de abajo (el enlace caduca en 24 horas).`) +
        trial +
        agency,
      { label: 'Crear mi contraseña y entrar', url: params.setPasswordUrl },
    ),
  };
}

/** Un administrador te ha añadido a su equipo. */
export function teamInvite(params: {
  name?: string | null;
  organizationName: string;
  inviterEmail?: string | null;
  setPasswordUrl: string;
  role: 'admin' | 'closer';
}): EmailTemplate {
  const hi = params.name?.trim() ? `Hola ${params.name.trim()},` : 'Hola,';
  const who = params.inviterEmail ? ` (${params.inviterEmail})` : '';
  return {
    subject: `Te han añadido a ${params.organizationName} en ${BRAND}`,
    html: layout(
      `Te han dado acceso a ${params.organizationName}`,
      p(hi) +
        p(`Un administrador${who} te ha añadido como ${params.role === 'admin' ? 'administrador' : 'closer'} de "${params.organizationName}". Elige tu contraseña para entrar.`),
      { label: 'Crear mi contraseña', url: params.setPasswordUrl },
    ),
  };
}

export function passwordReset(params: { resetUrl: string }): EmailTemplate {
  return {
    subject: `Restablecer tu contraseña de ${BRAND}`,
    html: layout(
      'Restablecer contraseña',
      p('Has pedido cambiar tu contraseña. Pulsa el botón para elegir una nueva. El enlace caduca en 1 hora.') +
        p('Si no has sido tú, ignora este correo: tu contraseña no cambia.'),
      { label: 'Elegir nueva contraseña', url: params.resetUrl },
    ),
  };
}

export function creditsLow(params: {
  organizationName: string;
  remainingPct: number;
  topupUrl: string;
}): EmailTemplate {
  return {
    subject: `Quedan pocos créditos en ${params.organizationName}`,
    html: layout(
      'Te quedan pocos créditos',
      p(`A la cuenta "${params.organizationName}" le queda aproximadamente el ${params.remainingPct}% de los créditos de este mes.`) +
        p('Cuando se agoten, el agente dejará de responder hasta la siguiente renovación o hasta que recargues.'),
      { label: 'Recargar créditos', url: params.topupUrl },
    ),
  };
}

export function creditsExhausted(params: { organizationName: string; topupUrl: string }): EmailTemplate {
  return {
    subject: `El agente de ${params.organizationName} se ha pausado: sin créditos`,
    html: layout(
      'Se han agotado los créditos',
      p(`La cuenta "${params.organizationName}" ha consumido todos los créditos del mes. El agente ha dejado de responder a los leads.`) +
        p('Recarga ahora para que vuelva a responder al instante; los mensajes que lleguen mientras tanto se contestarán en cuanto haya saldo.'),
      { label: 'Recargar créditos', url: params.topupUrl },
    ),
  };
}

export function paymentFailed(params: {
  organizationName: string;
  graceDays: number;
  portalUrl: string;
}): EmailTemplate {
  return {
    subject: `No hemos podido cobrar la suscripción de ${params.organizationName}`,
    html: layout(
      'Pago no completado',
      p(`El cobro de la suscripción de "${params.organizationName}" no se ha podido realizar.`) +
        p(`Tienes ${params.graceDays} días para actualizar la tarjeta. Pasado ese plazo la cuenta se pausará hasta regularizar el pago.`),
      { label: 'Actualizar forma de pago', url: params.portalUrl },
    ),
  };
}

export function trialEnding(params: {
  organizationName: string;
  daysLeft: number;
  priceEur: number;
  portalUrl: string;
}): EmailTemplate {
  return {
    subject: `Tu prueba de ${BRAND} termina en ${params.daysLeft} días`,
    html: layout(
      'Tu periodo de prueba está terminando',
      p(`La prueba de "${params.organizationName}" termina en ${params.daysLeft} días. Después se cobrará la suscripción (${params.priceEur} €/mes) con la tarjeta que indicaste.`) +
        p('Si no quieres continuar, puedes cancelar desde el portal de facturación antes de esa fecha.'),
      { label: 'Ver mi suscripción', url: params.portalUrl },
    ),
  };
}

export function subaccountCreated(params: {
  agencyName: string;
  subaccountName: string;
  adminEmail: string;
  manageUrl: string;
}): EmailTemplate {
  return {
    subject: `Subcuenta "${params.subaccountName}" creada`,
    html: layout(
      'Nueva subcuenta creada',
      p(`Se ha creado la subcuenta "${params.subaccountName}" dentro de ${params.agencyName}.`) +
        p(`Su administrador (${params.adminEmail}) ha recibido un correo con el acceso. La subcuenta paga su propio plan y tú recibes la comisión de afiliado por cada mes que pague.`),
      { label: 'Ver mis subcuentas', url: params.manageUrl },
    ),
  };
}

/** Invitación para registrarse (cliente o agencia). */
export function invitation(params: {
  isAgency: boolean;
  organizationName?: string | null;
  registerUrl: string;
  trialDays: number;
  priceEur: number;
  expiresAt: string;
}): EmailTemplate {
  const what = params.isAgency ? 'tu cuenta de agencia' : 'tu cuenta';
  const org = params.organizationName ? ` para "${params.organizationName}"` : '';
  return {
    subject: `Invitación para crear ${what} en ${BRAND}`,
    html: layout(
      `Crea ${what} en ${BRAND}`,
      p(`Te han invitado a crear ${what}${org}. Con el enlace de abajo eliges tu contraseña, das de alta la cuenta y empiezas con ${params.trialDays} días de prueba.`) +
        p(`Durante la prueba se pide una tarjeta, pero no se cobra nada hasta que termine. Después, el plan cuesta ${params.priceEur} €/mes${params.isAgency ? ' por subcuenta' : ''} e incluye una bolsa de créditos de IA cada mes.`) +
        p(`La invitación caduca el ${new Date(params.expiresAt).toLocaleDateString('es-ES')}.`),
      { label: 'Crear mi cuenta', url: params.registerUrl },
    ),
  };
}
