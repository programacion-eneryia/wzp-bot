import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SupabaseService } from '../supabase/supabase.service';
import { PlatformSettingsService } from '../platform/platform-settings.service';
import { EmailService } from '../email/email.service';
import { creditsExhausted, creditsLow } from '../email/email.templates';

export type BillingMode = 'legacy' | 'stripe' | 'agency_child';

type OrgCredit = {
  id: string;
  name: string;
  billing_mode: BillingMode;
  billing_email: string | null;
  credit_balance: number;
  monthly_credit_grant: number;
  credits_low_notified_at: string | null;
  credits_exhausted_notified_at: string | null;
};

export type CreditReason = 'grant' | 'trial' | 'usage' | 'topup' | 'adjustment';

export type CreditSummary = {
  metered: boolean;
  /** Saldo facturable (≈ USD de coste × margen). En la interfaz: créditos = saldo × 100. */
  balance: number;
  monthlyGrant: number;
  /** % del saldo del periodo que queda (null si no hay concesión mensual). */
  remainingPct: number | null;
  /** Coste real de IA este mes (USD) y lo que supone en saldo. */
  usedThisMonthUsd: number;
  usedThisMonthBillable: number;
  markup: number;
};

/**
 * Monedero de créditos por organización.
 *
 * Reglas:
 *   - Las organizaciones `billing_mode = 'legacy'` NO están medidas: nunca se
 *     les descuenta ni se les bloquea nada (cuentas que ya existían).
 *   - Cada llamada a la IA registrada en `ai_usage` descuenta
 *     `cost_usd × credit_markup` del saldo (idempotente por id de ai_usage).
 *   - Con saldo ≤ 0 el agente deja de responder (ver `hasCredit`); los
 *     mensajes pendientes se reintentan y salen al recargar.
 *   - Avisos por correo al 20 % (configurable) y al agotarse, una vez por
 *     periodo (se reinician en cada concesión mensual).
 */
@Injectable()
export class CreditsService {
  private readonly logger = new Logger(CreditsService.name);
  /** Caché corta de (modo, saldo) para no consultar la org en cada mensaje. */
  private readonly cache = new Map<string, { org: OrgCredit; at: number }>();
  private readonly cacheMs = 20_000;

  constructor(
    private readonly supabase: SupabaseService,
    private readonly settings: PlatformSettingsService,
    private readonly email: EmailService,
    private readonly config: ConfigService,
  ) {}

  /** ¿Puede esta organización seguir usando la IA? (true siempre para legacy). */
  async hasCredit(orgId: string): Promise<boolean> {
    const org = await this.load(orgId);
    if (!org || org.billing_mode === 'legacy') return true;
    return org.credit_balance > 0;
  }

  async isMetered(orgId: string): Promise<boolean> {
    const org = await this.load(orgId);
    return Boolean(org && org.billing_mode !== 'legacy');
  }

  /**
   * Descuenta el coste de una llamada a la IA. Nunca lanza (no debe tumbar la
   * respuesta al lead); los fallos se registran.
   */
  async consume(orgId: string, costUsd: number, usageId: string): Promise<void> {
    try {
      const org = await this.load(orgId);
      if (!org || org.billing_mode === 'legacy' || !(costUsd > 0)) return;
      const { credit_markup } = await this.settings.getBilling();
      const delta = -(costUsd * credit_markup);
      const balance = await this.apply(orgId, delta, 'usage', 'ai_usage', usageId);
      org.credit_balance = balance;
      await this.maybeNotify(org);
    } catch (err) {
      this.logger.warn(`No se pudo descontar el consumo de ${orgId}: ${String(err)}`);
    }
  }

  /** Concesión mensual incluida en el plan (idempotente por factura). */
  async grantMonthly(orgId: string, invoiceId: string, amount?: number): Promise<number> {
    const { monthly_credit_usd } = await this.settings.getBilling();
    const grant = amount ?? monthly_credit_usd;
    const balance = await this.apply(orgId, grant, 'grant', 'invoice', invoiceId, 'Créditos incluidos en el plan');
    await this.supabase.admin
      .from('organizations')
      .update({
        monthly_credit_grant: grant,
        credits_renewed_at: new Date().toISOString(),
        credits_low_notified_at: null,
        credits_exhausted_notified_at: null,
      })
      .eq('id', orgId);
    this.cache.delete(orgId);
    return balance;
  }

  /** Créditos del periodo de prueba (una sola vez por organización). */
  async grantTrial(orgId: string): Promise<number> {
    const { trial_credit_usd } = await this.settings.getBilling();
    const balance = await this.apply(orgId, trial_credit_usd, 'trial', 'organization', orgId, 'Créditos de prueba');
    await this.supabase.admin
      .from('organizations')
      .update({ monthly_credit_grant: trial_credit_usd, credits_renewed_at: new Date().toISOString() })
      .eq('id', orgId);
    this.cache.delete(orgId);
    return balance;
  }

  /** Recarga pagada (idempotente por pago). 1 € pagado = 1 unidad de saldo. */
  async topup(orgId: string, amount: number, paymentRef: string): Promise<number> {
    const balance = await this.apply(orgId, amount, 'topup', 'payment', paymentRef, 'Recarga de créditos');
    await this.supabase.admin
      .from('organizations')
      .update({ credits_exhausted_notified_at: null, credits_low_notified_at: null })
      .eq('id', orgId);
    this.cache.delete(orgId);
    return balance;
  }

  /** Ajuste manual del super-admin (positivo o negativo). */
  async adjust(orgId: string, delta: number, note: string, actorId: string): Promise<number> {
    const balance = await this.apply(orgId, delta, 'adjustment', null, null, note, actorId);
    this.cache.delete(orgId);
    return balance;
  }

  async summary(orgId: string): Promise<CreditSummary> {
    const [org, billing] = await Promise.all([this.load(orgId, true), this.settings.getBilling()]);
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    const { data } = await this.supabase.admin
      .from('ai_usage')
      .select('cost_usd')
      .eq('organization_id', orgId)
      .gte('created_at', monthStart.toISOString());
    const usedUsd = (data ?? []).reduce((s, r) => s + Number(r.cost_usd ?? 0), 0);
    const balance = Number(org?.credit_balance ?? 0);
    const grant = Number(org?.monthly_credit_grant ?? 0);
    return {
      metered: Boolean(org && org.billing_mode !== 'legacy'),
      balance,
      monthlyGrant: grant,
      remainingPct: grant > 0 ? Math.max(0, Math.min(100, Math.round((balance / grant) * 100))) : null,
      usedThisMonthUsd: usedUsd,
      usedThisMonthBillable: usedUsd * billing.credit_markup,
      markup: billing.credit_markup,
    };
  }

  async ledger(orgId: string, limit = 50) {
    const { data } = await this.supabase.admin
      .from('credit_ledger')
      .select('id, delta, balance_after, reason, ref_type, note, created_at')
      .eq('organization_id', orgId)
      .order('created_at', { ascending: false })
      .limit(limit);
    return data ?? [];
  }

  // ---------------------------------------------------------------------------

  private async apply(
    orgId: string,
    delta: number,
    reason: CreditReason,
    refType: string | null,
    refId: string | null,
    note: string | null = null,
    createdBy: string | null = null,
  ): Promise<number> {
    const res = (await this.supabase.admin.rpc('credit_apply', {
      p_org: orgId,
      p_delta: delta,
      p_reason: reason,
      p_ref_type: refType,
      p_ref_id: refId,
      p_note: note,
      p_created_by: createdBy,
    })) as { data: unknown; error: { message: string } | null };
    if (res.error) throw new Error(res.error.message);
    const balance = Number(res.data);
    const cached = this.cache.get(orgId);
    if (cached) cached.org.credit_balance = balance;
    return balance;
  }

  private async load(orgId: string, fresh = false): Promise<OrgCredit | null> {
    const cached = this.cache.get(orgId);
    if (!fresh && cached && Date.now() - cached.at < this.cacheMs) return cached.org;
    const { data } = await this.supabase.admin
      .from('organizations')
      .select(
        'id, name, billing_mode, billing_email, credit_balance, monthly_credit_grant, credits_low_notified_at, credits_exhausted_notified_at',
      )
      .eq('id', orgId)
      .maybeSingle();
    if (!data) return null;
    const org: OrgCredit = {
      id: data.id as string,
      name: data.name as string,
      billing_mode: ((data.billing_mode as string | null) ?? 'legacy') as BillingMode,
      billing_email: (data.billing_email as string | null) ?? null,
      credit_balance: Number(data.credit_balance ?? 0),
      monthly_credit_grant: Number(data.monthly_credit_grant ?? 0),
      credits_low_notified_at: (data.credits_low_notified_at as string | null) ?? null,
      credits_exhausted_notified_at: (data.credits_exhausted_notified_at as string | null) ?? null,
    };
    this.cache.set(orgId, { org, at: Date.now() });
    return org;
  }

  private async maybeNotify(org: OrgCredit) {
    const { low_credit_threshold_pct } = await this.settings.getBilling();
    const web = (this.config.get<string>('WEB_URL') ?? 'http://localhost:3000').split(',')[0].trim();
    const topupUrl = `${web}/dashboard/facturacion`;

    if (org.credit_balance <= 0) {
      if (org.credits_exhausted_notified_at) return;
      org.credits_exhausted_notified_at = new Date().toISOString();
      await this.supabase.admin
        .from('organizations')
        .update({ credits_exhausted_notified_at: org.credits_exhausted_notified_at })
        .eq('id', org.id);
      this.logger.warn(`Créditos agotados en ${org.name} (${org.id}); el agente queda en pausa`);
      await this.notifyAdmins(org, 'credits_exhausted', creditsExhausted({ organizationName: org.name, topupUrl }));
      return;
    }

    if (org.monthly_credit_grant > 0 && !org.credits_low_notified_at) {
      const pct = Math.round((org.credit_balance / org.monthly_credit_grant) * 100);
      if (pct <= low_credit_threshold_pct) {
        org.credits_low_notified_at = new Date().toISOString();
        await this.supabase.admin
          .from('organizations')
          .update({ credits_low_notified_at: org.credits_low_notified_at })
          .eq('id', org.id);
        await this.notifyAdmins(
          org,
          'credits_low',
          creditsLow({ organizationName: org.name, remainingPct: Math.max(pct, 1), topupUrl }),
        );
      }
    }
  }

  /** Correo a los admins de la organización (y al email de facturación si es distinto). */
  async notifyAdmins(
    org: { id: string; billing_email: string | null },
    template: string,
    content: { subject: string; html: string },
  ) {
    // Sin embed `profiles(...)`: memberships y profiles no tienen FK directa (PGRST200).
    const { data: members } = await this.supabase.admin
      .from('memberships')
      .select('user_id')
      .eq('organization_id', org.id)
      .eq('role', 'admin');
    const ids = (members ?? []).map((m) => m.user_id as string);
    const emails = new Set<string>();
    if (ids.length > 0) {
      const { data: profiles } = await this.supabase.admin.from('profiles').select('email').in('id', ids);
      for (const p of profiles ?? []) {
        const e = p.email as string | null;
        if (e) emails.add(e.toLowerCase());
      }
    }
    if (org.billing_email) emails.add(org.billing_email.toLowerCase());
    for (const to of emails) {
      await this.email.send({ to, template, content, organizationId: org.id });
    }
  }
}
