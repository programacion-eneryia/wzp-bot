import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SupabaseService } from '../supabase/supabase.service';
import { AuditService } from '../admin/audit.service';
import { EmailService } from '../email/email.service';
import { subaccountCreated } from '../email/email.templates';
import type { AuthContext } from '../auth/auth.types';
import { BillingService } from './billing.service';
import { type AccountPlan, ProvisioningService } from './provisioning.service';

export type Subaccount = {
  id: string;
  name: string;
  slug: string;
  status: string;
  billing_mode: string;
  subscription_status: string | null;
  trial_ends_at: string | null;
  created_at: string;
  credit_balance: number;
  monthly_credit_grant: number;
  members: number;
  channels: number;
  conversations_30d: number;
  ai_cost_month_usd: number;
  admin_email: string | null;
};

/**
 * Modo agencia (acordado 14-dic): una organización `kind = 'agency'` crea y
 * gestiona subcuentas. Cada subcuenta es un cliente normal que paga SU propio
 * plan (prueba de `trial_days` sin tarjeta o pago directo) y tiene su propio
 * monedero, agente, canales y equipo. La agencia:
 *   - paga una única suscripción por su cuenta de administración;
 *   - es la afiliada de cada subcuenta: cobra la comisión por cada mes pagado;
 *   - sus admins entran en cualquier subcuenta (AuthGuard) sin membresía explícita.
 */
@Injectable()
export class AgencyService {
  private readonly logger = new Logger(AgencyService.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    private readonly billing: BillingService,
    private readonly provisioning: ProvisioningService,
    private readonly config: ConfigService,
  ) {}

  /** Comprueba que la org activa es una agencia y el usuario su admin. */
  private async assertAgencyAdmin(ctx: AuthContext) {
    if (ctx.role !== 'admin' && !ctx.isPlatformAdmin) throw new ForbiddenException('Solo los administradores de la agencia');
    const org = await this.billing.org(ctx.organizationId);
    if (org.kind !== 'agency') throw new BadRequestException('Esta organización no es una agencia');
    return org;
  }

  async list(ctx: AuthContext): Promise<Subaccount[]> {
    await this.assertAgencyAdmin(ctx);
    const { data: orgs } = await this.supabase.admin
      .from('organizations')
      .select('id, name, slug, status, billing_mode, subscription_status, trial_ends_at, created_at, credit_balance, monthly_credit_grant')
      .eq('parent_organization_id', ctx.organizationId)
      .order('created_at', { ascending: false });
    const ids = (orgs ?? []).map((o) => o.id as string);
    if (ids.length === 0) return [];

    const since30 = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);

    const [{ data: members }, { data: channels }, { data: convs }, { data: usage }] = await Promise.all([
      // Sin embed `profiles(...)`: memberships y profiles no tienen FK directa (PGRST200).
      this.supabase.admin.from('memberships').select('organization_id, role, user_id').in('organization_id', ids),
      this.supabase.admin.from('channels').select('organization_id').in('organization_id', ids).eq('status', 'connected'),
      this.supabase.admin.from('conversations').select('organization_id').in('organization_id', ids).gte('last_inbound_at', since30),
      this.supabase.admin.from('ai_usage').select('organization_id, cost_usd').in('organization_id', ids).gte('created_at', monthStart.toISOString()),
    ]);

    const count = (rows: { organization_id: string }[] | null) => {
      const m = new Map<string, number>();
      for (const r of rows ?? []) m.set(r.organization_id, (m.get(r.organization_id) ?? 0) + 1);
      return m;
    };
    const memberCount = count(members ?? []);
    const channelCount = count(channels ?? []);
    const convCount = count(convs ?? []);
    const cost = new Map<string, number>();
    for (const u of (usage ?? []) as { organization_id: string; cost_usd: number }[]) {
      cost.set(u.organization_id, (cost.get(u.organization_id) ?? 0) + Number(u.cost_usd ?? 0));
    }
    const adminIds = [...new Set((members ?? []).filter((m) => m.role === 'admin').map((m) => m.user_id as string))];
    const emailByUser = new Map<string, string>();
    if (adminIds.length > 0) {
      const { data: profiles } = await this.supabase.admin.from('profiles').select('id, email').in('id', adminIds);
      for (const p of profiles ?? []) if (p.email) emailByUser.set(p.id as string, p.email as string);
    }
    const adminEmail = new Map<string, string>();
    for (const m of members ?? []) {
      const e = m.role === 'admin' ? emailByUser.get(m.user_id as string) : undefined;
      if (e && !adminEmail.has(m.organization_id as string)) adminEmail.set(m.organization_id as string, e);
    }

    return (orgs ?? []).map((o) => {
      const id = o.id as string;
      return {
        id,
        name: o.name as string,
        slug: o.slug as string,
        status: o.status as string,
        billing_mode: (o.billing_mode as string | null) ?? 'legacy',
        subscription_status: (o.subscription_status as string | null) ?? null,
        trial_ends_at: (o.trial_ends_at as string | null) ?? null,
        created_at: o.created_at as string,
        credit_balance: Number(o.credit_balance ?? 0),
        monthly_credit_grant: Number(o.monthly_credit_grant ?? 0),
        members: memberCount.get(id) ?? 0,
        channels: channelCount.get(id) ?? 0,
        conversations_30d: convCount.get(id) ?? 0,
        ai_cost_month_usd: Number((cost.get(id) ?? 0).toFixed(4)),
        admin_email: adminEmail.get(id) ?? null,
      };
    });
  }

  /**
   * Crea una subcuenta: organización hija (que paga su propio plan) + su
   * administrador (nuevo o existente) + correo de acceso. La agencia queda como
   * afiliada de la subcuenta.
   */
  async create(
    ctx: AuthContext,
    dto: { name: string; admin_email: string; admin_name?: string; plan?: AccountPlan },
  ): Promise<{ id: string; name: string; slug: string; admin_email: string; plan: AccountPlan }> {
    const agency = await this.assertAgencyAdmin(ctx);
    if (agency.status !== 'active') throw new BadRequestException('La agencia está suspendida: regulariza el pago para crear subcuentas');
    if (agency.billing_mode !== 'legacy' && !agency.stripe_subscription_id && !ctx.isPlatformAdmin) {
      throw new BadRequestException('Activa primero la suscripción de la agencia (Facturación) para crear subcuentas');
    }
    const plan: AccountPlan = dto.plan ?? 'trial';
    // Solo el super-admin puede crear cuentas gratuitas.
    if (plan === 'free' && !ctx.isPlatformAdmin) throw new BadRequestException('Las subcuentas son de prueba o de pago');

    const r = await this.provisioning.provision({
      name: dto.name,
      kind: 'client',
      plan,
      adminEmail: dto.admin_email,
      adminName: dto.admin_name ?? null,
      parentId: agency.id,
      referredBy: agency.id,
      actor: { userId: ctx.userId, email: ctx.email },
      auditAction: 'agency.subaccount.create',
    });

    void this.notifyAgency({ agency, subaccountName: r.name, adminEmail: r.admin_email ?? dto.admin_email, inviter: ctx.email });
    return { id: r.id, name: r.name, slug: r.slug, admin_email: r.admin_email ?? dto.admin_email.trim().toLowerCase(), plan };
  }

  /** Renombra o pausa/reactiva una subcuenta (pausar: el agente deja de responder). */
  async update(ctx: AuthContext, subId: string, patch: { name?: string }) {
    const agency = await this.assertAgencyAdmin(ctx);
    const child = await this.billing.org(subId);
    if (child.parent_organization_id !== agency.id) throw new ForbiddenException('Esa subcuenta no pertenece a tu agencia');
    const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (patch.name !== undefined) update.name = patch.name.trim();
    const { error } = await this.supabase.admin.from('organizations').update(update).eq('id', subId);
    if (error) throw new BadRequestException(error.message);
    return { ok: true };
  }

  /**
   * Da de baja una subcuenta: la suspende y la desvincula de la agencia (no se
   * borra nada). Su suscripción, si la tenía, la cancela el super-admin desde
   * Stripe. El borrado definitivo lo hace el super-admin.
   */
  async remove(ctx: AuthContext, subId: string) {
    const agency = await this.assertAgencyAdmin(ctx);
    const child = await this.billing.org(subId);
    if (child.parent_organization_id !== agency.id) throw new ForbiddenException('Esa subcuenta no pertenece a tu agencia');
    await this.supabase.admin
      .from('organizations')
      .update({ status: 'suspended', parent_organization_id: null, updated_at: new Date().toISOString() })
      .eq('id', subId);
    await this.audit.log({
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: 'agency.subaccount.remove',
      targetType: 'organization',
      targetId: subId,
      organizationId: agency.id,
      metadata: { name: child.name },
    });
    return { ok: true };
  }

  private async notifyAgency(p: {
    agency: { id: string; name: string; billing_email: string | null };
    subaccountName: string;
    adminEmail: string;
    inviter: string | null;
  }) {
    try {
      const web = (this.config.get<string>('WEB_URL') ?? 'http://localhost:3000').split(',')[0].trim();
      const to = p.agency.billing_email ?? p.inviter;
      if (!to || to.toLowerCase() === p.adminEmail.toLowerCase()) return;
      await this.email.send({
        to,
        template: 'subaccount_created',
        organizationId: p.agency.id,
        content: subaccountCreated({
          agencyName: p.agency.name,
          subaccountName: p.subaccountName,
          adminEmail: p.adminEmail,
          manageUrl: `${web}/dashboard/subcuentas`,
        }),
      });
    } catch (err) {
      this.logger.warn(`No se pudo avisar a la agencia ${p.agency.id}: ${String(err)}`);
    }
  }
}
