import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SupabaseService } from '../supabase/supabase.service';
import { AuditService } from '../admin/audit.service';
import { PlatformSettingsService } from '../platform/platform-settings.service';
import type { AuthContext } from '../auth/auth.types';
import { BillingService } from './billing.service';
import { ProvisioningService } from './provisioning.service';

export type AffiliateSummary = {
  code: string;
  url: string;
  commission_eur: number;
  plan_price_eur: number;
  referrals: Array<{
    id: string;
    name: string;
    status: string;
    subscription_status: string | null;
    trial_ends_at: string | null;
    created_at: string;
    is_subaccount: boolean;
    paid_months: number;
  }>;
  commissions: Array<{
    id: string;
    referred_organization_id: string;
    referred_name: string;
    amount: number;
    currency: string;
    status: string;
    period_start: string | null;
    period_end: string | null;
    created_at: string;
    paid_at: string | null;
  }>;
  totals: { pending: number; paid: number; referrals: number; paying: number };
};

/**
 * Programa de afiliados interno. Dos vías, misma comisión:
 *   1. Enlace de afiliado (/registro?ref=CODIGO): el referido se da de alta solo.
 *   2. Subcuentas de agencia: la agencia es automáticamente la afiliada de cada
 *      subcuenta que crea.
 * Cada mes que paga una organización referida se anota una comisión
 * (`affiliate_commissions`, estado `pending`) que el super-admin marca como pagada.
 */
@Injectable()
export class AffiliateService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly billing: BillingService,
    private readonly provisioning: ProvisioningService,
    private readonly settings: PlatformSettingsService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  private get webUrl() {
    return (this.config.get<string>('WEB_URL') ?? 'http://localhost:3000').split(',')[0].trim();
  }

  /** Panel "Afiliados" de la organización activa (admins). Genera el código si no lo tiene. */
  async summary(ctx: AuthContext): Promise<AffiliateSummary> {
    if (ctx.role !== 'admin' && !ctx.isPlatformAdmin) throw new ForbiddenException('Solo los administradores');
    const org = await this.billing.org(ctx.organizationId);
    const code = await this.provisioning.ensureAffiliateCode(org.id, org.name);
    const { affiliate_commission_eur, plan_price_eur } = await this.settings.getBilling();

    const [{ data: refs }, { data: comms }] = await Promise.all([
      this.supabase.admin
        .from('organizations')
        .select('id, name, status, subscription_status, trial_ends_at, created_at, parent_organization_id')
        .eq('referred_by_organization_id', org.id)
        .order('created_at', { ascending: false }),
      this.supabase.admin
        .from('affiliate_commissions')
        .select('id, referred_organization_id, amount, currency, status, period_start, period_end, created_at, paid_at')
        .eq('affiliate_organization_id', org.id)
        .order('created_at', { ascending: false })
        .limit(200),
    ]);

    const nameById = new Map<string, string>();
    for (const r of refs ?? []) nameById.set(r.id as string, r.name as string);
    const missing = [...new Set((comms ?? []).map((c) => c.referred_organization_id as string).filter((id) => !nameById.has(id)))];
    if (missing.length > 0) {
      const { data: extra } = await this.supabase.admin.from('organizations').select('id, name').in('id', missing);
      for (const r of extra ?? []) nameById.set(r.id as string, r.name as string);
    }

    const paidMonths = new Map<string, number>();
    let pending = 0;
    let paid = 0;
    for (const c of comms ?? []) {
      const rid = c.referred_organization_id as string;
      paidMonths.set(rid, (paidMonths.get(rid) ?? 0) + 1);
      if (c.status === 'paid') paid += Number(c.amount);
      else if (c.status === 'pending') pending += Number(c.amount);
    }

    const referrals = (refs ?? []).map((r) => ({
      id: r.id as string,
      name: r.name as string,
      status: r.status as string,
      subscription_status: (r.subscription_status as string | null) ?? null,
      trial_ends_at: (r.trial_ends_at as string | null) ?? null,
      created_at: r.created_at as string,
      is_subaccount: r.parent_organization_id === org.id,
      paid_months: paidMonths.get(r.id as string) ?? 0,
    }));

    return {
      code,
      url: `${this.webUrl}/registro?ref=${encodeURIComponent(code)}`,
      commission_eur: affiliate_commission_eur,
      plan_price_eur,
      referrals,
      commissions: (comms ?? []).map((c) => ({
        id: c.id as string,
        referred_organization_id: c.referred_organization_id as string,
        referred_name: nameById.get(c.referred_organization_id as string) ?? 'Cuenta',
        amount: Number(c.amount),
        currency: c.currency as string,
        status: c.status as string,
        period_start: (c.period_start as string | null) ?? null,
        period_end: (c.period_end as string | null) ?? null,
        created_at: c.created_at as string,
        paid_at: (c.paid_at as string | null) ?? null,
      })),
      totals: {
        pending: Number(pending.toFixed(2)),
        paid: Number(paid.toFixed(2)),
        referrals: referrals.length,
        paying: referrals.filter((r) => r.subscription_status === 'active').length,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Super-admin: liquidación de comisiones
  // ---------------------------------------------------------------------------

  async listCommissions(status?: string) {
    let q = this.supabase.admin
      .from('affiliate_commissions')
      .select('id, affiliate_organization_id, referred_organization_id, amount, currency, status, period_start, period_end, created_at, paid_at, note')
      .order('created_at', { ascending: false })
      .limit(500);
    if (status) q = q.eq('status', status);
    const { data } = await q;
    const ids = [...new Set((data ?? []).flatMap((c) => [c.affiliate_organization_id as string, c.referred_organization_id as string]))];
    const names = new Map<string, string>();
    if (ids.length > 0) {
      const { data: orgs } = await this.supabase.admin.from('organizations').select('id, name').in('id', ids);
      for (const o of orgs ?? []) names.set(o.id as string, o.name as string);
    }
    return (data ?? []).map((c) => ({
      ...c,
      amount: Number(c.amount),
      affiliate_name: names.get(c.affiliate_organization_id as string) ?? '—',
      referred_name: names.get(c.referred_organization_id as string) ?? '—',
    }));
  }

  async setCommissionStatus(ctx: AuthContext, id: string, status: 'pending' | 'paid' | 'canceled', note?: string) {
    const patch: Record<string, unknown> = { status };
    if (note !== undefined) patch.note = note?.trim() || null;
    patch.paid_at = status === 'paid' ? new Date().toISOString() : null;
    const { data, error } = await this.supabase.admin.from('affiliate_commissions').update(patch).eq('id', id).select('id').maybeSingle();
    if (error) throw new BadRequestException(error.message);
    if (!data) throw new BadRequestException('Comisión no encontrada');
    await this.audit.log({
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: 'affiliate.commission.update',
      targetType: 'affiliate_commission',
      targetId: id,
      metadata: { status, note: note ?? null },
    });
    return { ok: true };
  }
}
