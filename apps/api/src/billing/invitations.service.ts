import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { SupabaseService } from '../supabase/supabase.service';
import { UsersAdminService } from '../admin/users-admin.service';
import { AuditService } from '../admin/audit.service';
import { EmailService } from '../email/email.service';
import { invitation as invitationTpl, welcomeAccess } from '../email/email.templates';
import { PlatformSettingsService } from '../platform/platform-settings.service';
import type { AuthContext } from '../auth/auth.types';
import { ProvisioningService } from './provisioning.service';

export type InvitationRow = {
  id: string;
  token: string;
  email: string | null;
  kind: 'client' | 'agency';
  organization_name: string | null;
  affiliate_code: string | null;
  note: string | null;
  expires_at: string;
  used_at: string | null;
  used_by_organization_id: string | null;
  created_at: string;
  url: string;
};

/**
 * Registro SOLO por invitación. El super-admin genera un enlace (y opcionalmente
 * lo envía por correo); con él, la persona crea su usuario + organización en
 * /registro y pasa al Checkout de Stripe (prueba con tarjeta). Hasta completar
 * el Checkout la organización queda `suspended` (solo puede ver Facturación).
 */
@Injectable()
export class InvitationsService {
  private readonly logger = new Logger(InvitationsService.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly users: UsersAdminService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    private readonly settings: PlatformSettingsService,
    private readonly config: ConfigService,
    private readonly provisioning: ProvisioningService,
  ) {}

  private get webUrl() {
    return (this.config.get<string>('WEB_URL') ?? 'http://localhost:3000').split(',')[0].trim();
  }

  private withUrl<T extends { token: string }>(row: T): T & { url: string } {
    return { ...row, url: `${this.webUrl}/registro?token=${encodeURIComponent(row.token)}` };
  }

  async list(): Promise<InvitationRow[]> {
    const { data } = await this.supabase.admin
      .from('invitations')
      .select('id, token, email, kind, organization_name, affiliate_code, note, expires_at, used_at, used_by_organization_id, created_at')
      .order('created_at', { ascending: false })
      .limit(200);
    return ((data ?? []) as Omit<InvitationRow, 'url'>[]).map((r) => this.withUrl(r));
  }

  async create(
    ctx: AuthContext,
    dto: { email?: string; kind: 'client' | 'agency'; organization_name?: string; affiliate_code?: string; note?: string; expires_days?: number; send_email?: boolean },
  ): Promise<InvitationRow> {
    if (dto.affiliate_code) {
      const { data } = await this.supabase.admin.from('organizations').select('id').ilike('affiliate_code', dto.affiliate_code.trim()).maybeSingle();
      if (!data) throw new BadRequestException('Código de afiliado desconocido');
    }
    const token = randomBytes(24).toString('base64url');
    const expires = new Date(Date.now() + (dto.expires_days ?? 14) * 86_400_000).toISOString();
    const { data, error } = await this.supabase.admin
      .from('invitations')
      .insert({
        token,
        email: dto.email?.trim().toLowerCase() || null,
        kind: dto.kind,
        organization_name: dto.organization_name?.trim() || null,
        affiliate_code: dto.affiliate_code?.trim() || null,
        note: dto.note?.trim() || null,
        expires_at: expires,
        created_by: ctx.userId,
      })
      .select('id, token, email, kind, organization_name, affiliate_code, note, expires_at, used_at, used_by_organization_id, created_at')
      .single();
    if (error) throw new BadRequestException(error.message);
    const row = this.withUrl(data);

    if (dto.send_email && row.email) {
      const { trial_days, plan_price_eur } = await this.settings.getBilling();
      void this.email.send({
        to: row.email,
        template: 'invitation',
        content: invitationTpl({
          isAgency: row.kind === 'agency',
          organizationName: row.organization_name,
          registerUrl: row.url,
          trialDays: trial_days,
          priceEur: plan_price_eur,
          expiresAt: row.expires_at,
        }),
      });
    }
    await this.audit.log({
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: 'invitation.create',
      targetType: 'invitation',
      targetId: row.id,
      metadata: { email: row.email, kind: row.kind },
    });
    return row;
  }

  async revoke(ctx: AuthContext, id: string) {
    const { error } = await this.supabase.admin.from('invitations').delete().eq('id', id).is('used_at', null);
    if (error) throw new BadRequestException(error.message);
    await this.audit.log({ actorId: ctx.userId, actorEmail: ctx.email, action: 'invitation.revoke', targetType: 'invitation', targetId: id });
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Público (/registro)
  // ---------------------------------------------------------------------------

  /** Datos mínimos para pintar el formulario. No revela nada más. */
  async peek(token: string) {
    const inv = await this.valid(token);
    const { trial_days, plan_price_eur } = await this.settings.getBilling();
    return {
      kind: inv.kind,
      email: inv.email,
      organization_name: inv.organization_name,
      trial_days,
      plan_price_eur,
    };
  }

  /**
   * Alta: usuario + organización + membresía admin. La organización nace
   * `suspended` hasta completar el Checkout (así se exige tarjeta para entrar).
   */
  async register(dto: { token: string; email: string; password: string; full_name?: string; organization_name?: string }) {
    const inv = await this.valid(dto.token);
    const email = dto.email.trim().toLowerCase();
    if (inv.email && inv.email !== email) throw new BadRequestException('Esta invitación es para otro correo');
    if (dto.password.length < 8) throw new BadRequestException('La contraseña debe tener al menos 8 caracteres');
    const orgName = (dto.organization_name ?? inv.organization_name ?? '').trim();
    if (orgName.length < 2) throw new BadRequestException('Indica el nombre de tu empresa');

    if (await this.users.findByEmail(email)) {
      throw new BadRequestException('Ya existe una cuenta con ese correo. Inicia sesión o recupera la contraseña.');
    }

    let referredBy: string | null = null;
    if (inv.affiliate_code) {
      const { data } = await this.supabase.admin.from('organizations').select('id').ilike('affiliate_code', inv.affiliate_code).maybeSingle();
      referredBy = (data?.id as string | undefined) ?? null;
    }

    const userId = await this.users.createAuthUser({ email, password: dto.password, fullName: dto.full_name });

    const slug = await this.uniqueSlug(orgName);
    const { data: org, error } = await this.supabase.admin
      .from('organizations')
      .insert({
        name: orgName,
        slug,
        plan: 'setter',
        kind: inv.kind,
        billing_mode: 'stripe',
        billing_email: email,
        status: 'suspended', // hasta completar el Checkout
        referred_by_organization_id: referredBy,
        created_by: userId,
      })
      .select('id')
      .single();
    if (error) {
      await this.users.deleteAuthUser(userId).catch(() => undefined);
      throw new BadRequestException(error.message);
    }
    const orgId = org.id as string;
    await this.supabase.admin.from('memberships').insert({ user_id: userId, organization_id: orgId, role: 'admin' });
    await this.supabase.admin
      .from('invitations')
      .update({ used_at: new Date().toISOString(), used_by_organization_id: orgId })
      .eq('id', inv.id);

    const { trial_days } = await this.settings.getBilling();
    void this.email.send({
      to: email,
      template: 'welcome_access',
      organizationId: orgId,
      content: welcomeAccess({
        name: dto.full_name,
        organizationName: orgName,
        isAgency: inv.kind === 'agency',
        setPasswordUrl: this.users.loginUrl(),
        trialDays: trial_days,
      }),
    });
    await this.audit.log({
      actorId: userId,
      actorEmail: email,
      action: 'organization.register',
      targetType: 'organization',
      targetId: orgId,
      organizationId: orgId,
      metadata: { kind: inv.kind, invitation: inv.id, referred_by: referredBy },
    });
    this.logger.log(`Alta por invitación: ${orgName} (${inv.kind}) · ${email}`);
    return { organization_id: orgId };
  }

  // ---------------------------------------------------------------------------
  // Público: alta por enlace de afiliado (/registro?ref=CODIGO)
  // ---------------------------------------------------------------------------

  async peekAffiliate(code: string) {
    const aff = await this.provisioning.affiliateByCode(code);
    if (!aff) throw new NotFoundException('Enlace de afiliado no válido');
    const { trial_days, plan_price_eur, trial_credit_usd } = await this.settings.getBilling();
    return { affiliate_name: aff.name, trial_days, plan_price_eur, trial_credits: Math.round(trial_credit_usd * 100) };
  }

  /**
   * Alta por enlace de afiliado: cuenta de cliente en modo prueba (sin tarjeta,
   * `trial_days` días y créditos de prueba) referida al afiliado.
   */
  async registerByAffiliate(dto: { ref: string; email: string; password: string; full_name?: string; organization_name?: string }) {
    const aff = await this.provisioning.affiliateByCode(dto.ref);
    if (!aff) throw new NotFoundException('Enlace de afiliado no válido');
    if (dto.password.length < 8) throw new BadRequestException('La contraseña debe tener al menos 8 caracteres');
    const orgName = (dto.organization_name ?? '').trim();
    if (orgName.length < 2) throw new BadRequestException('Indica el nombre de tu empresa');
    const r = await this.provisioning.provision({
      name: orgName,
      kind: 'client',
      plan: 'trial',
      adminEmail: dto.email,
      adminName: dto.full_name ?? null,
      password: dto.password,
      referredBy: aff.id,
      actor: { userId: null, email: dto.email.trim().toLowerCase() },
      auditAction: 'organization.register',
    });
    this.logger.log(`Alta por afiliado ${aff.name}: ${orgName} · ${r.admin_email}`);
    return { organization_id: r.id };
  }

  private async valid(token: string) {
    const { data } = await this.supabase.admin
      .from('invitations')
      .select('id, email, kind, organization_name, affiliate_code, expires_at, used_at')
      .eq('token', token)
      .maybeSingle();
    if (!data) throw new NotFoundException('Invitación no válida');
    if (data.used_at) throw new BadRequestException('Esta invitación ya se ha usado');
    if (new Date(data.expires_at as string).getTime() < Date.now()) throw new BadRequestException('Esta invitación ha caducado');
    return data;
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
}
