import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SupabaseService } from '../supabase/supabase.service';
import { htmlToText, type EmailTemplate } from './email.templates';

export type SendResult = { ok: boolean; id?: string; mocked?: boolean; error?: string };

/**
 * Correo transaccional por Resend (API HTTP, sin SDK). Sin `RESEND_API_KEY`
 * no se envía nada: el correo se registra como `mocked` y se vuelca al log,
 * así todo el flujo se puede probar en local antes de tener el dominio
 * verificado. Cada envío queda en `email_logs`.
 *
 * Variables de entorno:
 *   RESEND_API_KEY   clave de Resend (https://resend.com/api-keys)
 *   EMAIL_FROM       remitente, p.ej. "Eneryeter <no-reply@eneryeter.com>"
 *   EMAIL_REPLY_TO   opcional
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly apiKey: string | null;
  private readonly from: string;
  private readonly replyTo: string | null;

  constructor(
    private readonly config: ConfigService,
    private readonly supabase: SupabaseService,
  ) {
    this.apiKey = this.config.get<string>('RESEND_API_KEY')?.trim() || null;
    this.from = this.config.get<string>('EMAIL_FROM')?.trim() || 'Eneryeter <no-reply@eneryeter.com>';
    this.replyTo = this.config.get<string>('EMAIL_REPLY_TO')?.trim() || null;
    if (!this.apiKey) this.logger.warn('RESEND_API_KEY no configurada: los correos se simulan (mock)');
  }

  get enabled(): boolean {
    return Boolean(this.apiKey);
  }

  async send(params: {
    to: string;
    template: string;
    content: EmailTemplate;
    organizationId?: string | null;
  }): Promise<SendResult> {
    const to = params.to.trim().toLowerCase();
    const text = htmlToText(params.content.html);

    if (!this.apiKey) {
      this.logger.log(`[email mock] → ${to} · ${params.template} · "${params.content.subject}"\n${text.slice(0, 600)}`);
      await this.log({ ...params, to, status: 'mocked' });
      return { ok: true, mocked: true };
    }

    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: this.from,
          to: [to],
          subject: params.content.subject,
          html: params.content.html,
          text,
          ...(this.replyTo ? { reply_to: this.replyTo } : {}),
          tags: [{ name: 'template', value: params.template }],
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
      if (!res.ok) {
        const error = body.message ?? `Resend ${res.status}`;
        this.logger.error(`No se pudo enviar "${params.template}" a ${to}: ${error}`);
        await this.log({ ...params, to, status: 'failed', error });
        return { ok: false, error };
      }
      await this.log({ ...params, to, status: 'sent', providerId: body.id });
      return { ok: true, id: body.id };
    } catch (err) {
      const error = String(err);
      this.logger.error(`No se pudo enviar "${params.template}" a ${to}: ${error}`);
      await this.log({ ...params, to, status: 'failed', error });
      return { ok: false, error };
    }
  }

  private async log(params: {
    to: string;
    template: string;
    content: EmailTemplate;
    organizationId?: string | null;
    status: 'sent' | 'failed' | 'mocked';
    providerId?: string;
    error?: string;
  }) {
    try {
      await this.supabase.admin.from('email_logs').insert({
        organization_id: params.organizationId ?? null,
        to_email: params.to,
        template: params.template,
        subject: params.content.subject,
        status: params.status,
        provider_id: params.providerId ?? null,
        error: params.error ?? null,
      });
    } catch (err) {
      this.logger.warn(`No se pudo registrar el correo en email_logs: ${String(err)}`);
    }
  }
}
