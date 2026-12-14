import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import { UsersAdminService } from '../admin/users-admin.service';
import { AuditService } from '../admin/audit.service';
import { EmailService } from '../email/email.service';
import { welcomeAccess } from '../email/email.templates';
import { PlatformSettingsService } from '../platform/platform-settings.service';
import { CreditsService } from './credits.service';

/**
 * Tipo de alta acordado con negocio:
 *   - free  : sin cobro ni créditos (cuentas internas / pruebas nuestras). Igual que legacy.
 *   - trial : acceso inmediato SIN tarjeta durante `trial_days` días con
 *             `trial_credit_usd` de créditos; al vencer, suspendida hasta suscribirse.
 *   - paid  : nace suspendida; solo ve Facturación hasta activar la suscripción
 *             (Checkout sin periodo de prueba).
 */
export type AccountPlan = 'free' | 'trial' | 'paid';
export const ACCOUNT_PLANS: AccountPlan[] = ['free', 'trial', 'paid'];

export type ProvisionInput = {
  name: string;
  kind: 'client' | 'agency';
  plan: AccountPlan;
  /** Administrador de la cuenta. Sin correo, la organización se crea vacía. */
  adminEmail?: string | null;
  adminName?: string | null;
  /** Contraseña elegida por el propio usuario (registro público). Si falta, se envía enlace para fijarla. */
  password?: string | null;
  /** Agencia a la que pertenece (acceso de sus admins + comisión). */
  parentId?: string | null;
  /** Organización afiliada que la ha traído (cobra comisión por cada mes pagado). */
  referredBy?: string | null;
  actor: { userId: string | null; email: string | null };
  /** `false` para altas donde el propio usuario ya está delante (registro público). */
  sendAccessEmail?: boolean;
  auditAction?: string;
};

export type ProvisionResult = {
  id: string;
  name: string;
  slug: string;
  plan: AccountPlan;
  admin_email: string | null;
  user_id: string | null;
  is_new_user: boolean;
  affiliate_code: string | null;
};

/**
 * Alta de organizaciones en un único sitio: lo usan el panel de plataforma
 * (super-admin), las agencias ("Mis subcuentas") y el registro por enlace de
 * afiliado. Organización + administrador + créditos iniciales + correo de acceso.
 */
@Injectable()
export class ProvisioningService {
  private readonly logger = new Logger(ProvisioningService.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly users: UsersAdminService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    private readonly settings: PlatformSettingsService,
    private readonly credits: CreditsService,
  ) {}

  async provision(input: ProvisionInput): Promise<ProvisionResult> {
    const name = input.name.trim();
    if (name.length < 2) throw new BadRequestException('Nombre demasiado corto');
    if (!ACCOUNT_PLANS.includes(input.plan)) throw new BadRequestException('Tipo de plan no válido');
    const email = input.adminEmail?.trim().toLowerCase() || null;
    if (input.password && !email) throw new BadRequestException('Falta el correo del administrador');

    const existing = email ? await this.users.findByEmail(email) : null;
    if (existing && input.password) {
      throw new BadRequestException('Ya existe una cuenta con ese correo. Inicia sesión o recupera la contraseña.');
    }

    const { trial_days } = await this.settings.getBilling();
    const now = new Date();
    const slug = await this.uniqueSlug(name);
    const affiliateCode = input.kind === 'agency' ? await this.uniqueAffiliateCode(name) : null;

    const row: Record<string, unknown> = {
      name,
      slug,
      plan: input.plan === 'free' ? 'free' : 'setter',
      kind: input.kind,
      parent_organization_id: input.parentId ?? null,
      referred_by_organization_id: input.referredBy ?? null,
      billing_email: email,
      affiliate_code: affiliateCode,
      created_by: input.actor.userId,
      // Las agencias tienen un panel simple (subcuentas, afiliados, facturación): sin tour.
      onboarding_completed_at: input.kind === 'agency' ? now.toISOString() : null,
    };
    switch (input.plan) {
      case 'free':
        Object.assign(row, { billing_mode: 'legacy', status: 'active', trial_ends_at: null });
        break;
      case 'trial':
        Object.assign(row, {
          billing_mode: 'stripe',
          status: 'active',
          trial_ends_at: new Date(now.getTime() + trial_days * 86_400_000).toISOString(),
        });
        break;
      case 'paid':
        // `trial_ends_at` en el pasado = prueba ya consumida: el Checkout no la ofrece.
        Object.assign(row, { billing_mode: 'stripe', status: 'suspended', trial_ends_at: now.toISOString() });
        break;
    }

    const { data: org, error } = await this.supabase.admin.from('organizations').insert(row).select('id').single();
    if (error) throw new BadRequestException(error.message);
    const orgId = org.id as string;

    // Administrador.
    let userId: string | null = null;
    let isNew = false;
    if (email) {
      try {
        if (existing) {
          userId = existing.id;
        } else {
          userId = await this.users.createAuthUser({
            email,
            password: input.password ?? this.users.randomPassword(),
            fullName: input.adminName ?? undefined,
          });
          isNew = true;
        }
        await this.supabase.admin
          .from('memberships')
          .upsert({ user_id: userId, organization_id: orgId, role: 'admin' }, { onConflict: 'organization_id,user_id' });
      } catch (err) {
        await this.supabase.admin.from('organizations').delete().eq('id', orgId);
        if (isNew && userId) await this.users.deleteAuthUser(userId).catch(() => undefined);
        throw err;
      }
    }

    // Créditos de prueba.
    if (input.plan === 'trial') {
      try {
        await this.credits.grantTrial(orgId);
      } catch (err) {
        this.logger.warn(`No se pudieron conceder los créditos de prueba a ${orgId}: ${String(err)}`);
      }
    }

    // Correo de acceso (con enlace para fijar contraseña si el usuario es nuevo y no la eligió él).
    // Se espera (no fire-and-forget): en serverless el proceso se congela al responder.
    if (email && input.sendAccessEmail !== false) {
      await this.sendAccess({ orgId, name, email, adminName: input.adminName ?? null, isAgency: input.kind === 'agency', needsPassword: isNew && !input.password, plan: input.plan, trialDays: trial_days });
    }

    await this.audit.log({
      actorId: input.actor.userId ?? userId,
      actorEmail: input.actor.email ?? email,
      action: input.auditAction ?? 'organization.create',
      targetType: 'organization',
      targetId: orgId,
      organizationId: input.parentId ?? orgId,
      metadata: { name, slug, kind: input.kind, plan: input.plan, admin_email: email, referred_by: input.referredBy ?? null },
    });
    this.logger.log(`Alta: ${name} (${input.kind}, ${input.plan})${email ? ` · ${email}` : ''}`);

    return { id: orgId, name, slug, plan: input.plan, admin_email: email, user_id: userId, is_new_user: isNew, affiliate_code: affiliateCode };
  }

  /** Organización afiliada a partir de su código (insensible a mayúsculas). */
  async affiliateByCode(code: string): Promise<{ id: string; name: string } | null> {
    const clean = code.trim();
    if (!clean) return null;
    const { data } = await this.supabase.admin.from('organizations').select('id, name').ilike('affiliate_code', clean).maybeSingle();
    return data ? { id: data.id as string, name: data.name as string } : null;
  }

  /** Asigna un código de afiliado a una organización que aún no lo tiene. */
  async ensureAffiliateCode(orgId: string, name: string): Promise<string> {
    const { data } = await this.supabase.admin.from('organizations').select('affiliate_code').eq('id', orgId).maybeSingle();
    const current = data?.affiliate_code as string | null | undefined;
    if (current) return current;
    const code = await this.uniqueAffiliateCode(name);
    await this.supabase.admin.from('organizations').update({ affiliate_code: code }).eq('id', orgId);
    return code;
  }

  private async sendAccess(p: {
    orgId: string;
    name: string;
    email: string;
    adminName: string | null;
    isAgency: boolean;
    needsPassword: boolean;
    plan: AccountPlan;
    trialDays: number;
  }) {
    try {
      const url = p.needsPassword ? await this.users.generateSetPasswordLink(p.email) : this.users.loginUrl();
      await this.email.send({
        to: p.email,
        template: 'welcome_access',
        organizationId: p.orgId,
        content: welcomeAccess({
          name: p.adminName,
          organizationName: p.name,
          isAgency: p.isAgency,
          setPasswordUrl: url,
          trialDays: p.plan === 'trial' ? p.trialDays : null,
        }),
      });
    } catch (err) {
      this.logger.warn(`No se pudo enviar el correo de acceso a ${p.email}: ${String(err)}`);
    }
  }

  private async uniqueSlug(name: string): Promise<string> {
    const base =
      name
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'cuenta';
    for (let i = 0; i < 20; i++) {
      const slug = i === 0 ? base : `${base}-${Math.random().toString(36).slice(2, 6)}`;
      const { data } = await this.supabase.admin.from('organizations').select('id').eq('slug', slug).maybeSingle();
      if (!data) return slug;
    }
    throw new BadRequestException('No se pudo generar un identificador único');
  }

  /** Código corto y legible (p. ej. "DENTALNORTE", "DENTALNORTE2") para enlaces de afiliado. */
  private async uniqueAffiliateCode(name: string): Promise<string> {
    const base =
      name
        .toUpperCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^A-Z0-9]+/g, '')
        .slice(0, 12) || 'SOCIO';
    for (let i = 0; i < 50; i++) {
      const code = i === 0 ? base : `${base}${i + 1}`;
      const { data } = await this.supabase.admin.from('organizations').select('id').ilike('affiliate_code', code).maybeSingle();
      if (!data) return code;
    }
    throw new BadRequestException('No se pudo generar un código de afiliado');
  }
}
