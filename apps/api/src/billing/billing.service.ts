import { BadRequestException, ForbiddenException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Stripe from 'stripe';
import { SupabaseService } from '../supabase/supabase.service';
import { PlatformSettingsService } from '../platform/platform-settings.service';
import { ErrorLogService } from '../platform/error-log.service';
import { EmailService } from '../email/email.service';
import { paymentFailed, trialEnding } from '../email/email.templates';
import type { AuthContext } from '../auth/auth.types';
import { CreditsService, type BillingMode } from './credits.service';
import { LiveStripe, MockStripe, type StripeGateway } from './stripe.gateway';

type OrgBilling = {
  id: string;
  name: string;
  kind: 'client' | 'agency';
  status: string;
  billing_mode: BillingMode;
  billing_email: string | null;
  parent_organization_id: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_subscription_item_id: string | null;
  subscription_status: string | null;
  trial_ends_at: string | null;
  next_charge_at: string | null;
  referred_by_organization_id: string | null;
  affiliate_code: string | null;
};

export type BillingStatus = {
  mode: 'live' | 'mock';
  billing_mode: BillingMode;
  kind: 'client' | 'agency';
  status: string;
  subscription_status: string | null;
  trial_ends_at: string | null;
  next_charge_at: string | null;
  has_subscription: boolean;
  /** Cantidad facturada (siempre 1: cada cuenta paga su propio plan). */
  quantity: number;
  /** Para agencias: nº de subcuentas. */
  subaccounts: number;
  /** Prueba sin tarjeta en curso (sin suscripción y `trial_ends_at` en el futuro). */
  trial_active: boolean;
  plan_price_eur: number;
  /** Si la organización es subcuenta de una agencia, quién paga. */
  paid_by: { id: string; name: string } | null;
  credits: Awaited<ReturnType<CreditsService['summary']>>;
  payments: Array<{
    id: string;
    amount: number;
    currency: string;
    kind: string;
    status: string;
    period_start: string | null;
    period_end: string | null;
    invoice_url: string | null;
    created_at: string;
  }>;
};

const ORG_COLS =
  'id, name, kind, status, billing_mode, billing_email, parent_organization_id, stripe_customer_id, stripe_subscription_id, stripe_subscription_item_id, subscription_status, trial_ends_at, next_charge_at, referred_by_organization_id, affiliate_code';

/**
 * Suscripciones, recargas y webhooks de Stripe.
 *
 * Modelo (acordado 14-dic):
 *   - Toda cuenta de pago (cliente directo, agencia o subcuenta de agencia) tiene
 *     SU propia suscripción al precio del plan (450 €/mes). Cada mes pagado
 *     concede los créditos incluidos a esa cuenta.
 *   - Prueba: `trial_days` días sin tarjeta con `trial_credit_usd` de créditos
 *     (la concede el alta, ver ProvisioningService). Al vencer sin suscripción,
 *     el cron la suspende. El Checkout no vuelve a ofrecer prueba.
 *   - Afiliados: si la cuenta fue referida (enlace o subcuenta de agencia), cada
 *     mes pagado anota una comisión al afiliado.
 *   - `agency_child` (la agencia paga por la subcuenta) se mantiene solo por
 *     compatibilidad; ya no se crean cuentas así.
 *   - Legacy: sin cobro automático. Nada de esto les afecta.
 *
 * Sin `STRIPE_SECRET_KEY` real se usa `MockStripe`, que inyecta los mismos
 * eventos que mandaría Stripe, así que el flujo completo se prueba en local.
 */
@Injectable()
export class BillingService implements OnModuleInit {
  private readonly logger = new Logger(BillingService.name);
  private gateway!: StripeGateway;
  private priceSetter!: string;
  private webUrl!: string;

  constructor(
    private readonly config: ConfigService,
    private readonly supabase: SupabaseService,
    private readonly settings: PlatformSettingsService,
    private readonly credits: CreditsService,
    private readonly email: EmailService,
    private readonly errors: ErrorLogService,
  ) {}

  onModuleInit() {
    const key = this.config.get<string>('STRIPE_SECRET_KEY')?.trim() ?? '';
    // STRIPE_MODE=mock fuerza la simulación aunque haya clave (p.ej. claves caducadas en local).
    const forceMock = (this.config.get<string>('STRIPE_MODE') ?? '').toLowerCase() === 'mock';
    const isReal = !forceMock && /^(sk|rk)_(live|test)_/.test(key);
    this.gateway = isReal
      ? new LiveStripe(key, this.config.get<string>('STRIPE_WEBHOOK_SECRET')?.trim() || null)
      : new MockStripe((e) => this.handleEvent(e));
    this.priceSetter = this.config.get<string>('STRIPE_PRICE_SETTER')?.trim() || 'price_mock_setter';
    this.webUrl = (this.config.get<string>('WEB_URL') ?? 'http://localhost:3000').split(',')[0].trim();
    this.logger.log(`Stripe en modo ${this.gateway.mode}`);
  }

  get mode() {
    return this.gateway.mode;
  }

  get stripe(): StripeGateway {
    return this.gateway;
  }

  // ---------------------------------------------------------------------------
  // Consultas
  // ---------------------------------------------------------------------------

  async status(orgId: string): Promise<BillingStatus> {
    const org = await this.org(orgId);
    const [{ plan_price_eur }, credits, payments, subaccounts, parent] = await Promise.all([
      this.settings.getBilling(),
      this.credits.summary(orgId),
      this.payments(orgId),
      org.kind === 'agency' ? this.childCount(orgId) : Promise.resolve(0),
      org.parent_organization_id ? this.org(org.parent_organization_id).catch(() => null) : Promise.resolve(null),
    ]);
    return {
      mode: this.gateway.mode,
      billing_mode: org.billing_mode,
      kind: org.kind,
      status: org.status,
      subscription_status: org.subscription_status,
      trial_ends_at: org.trial_ends_at,
      next_charge_at: org.next_charge_at,
      has_subscription: Boolean(org.stripe_subscription_id),
      quantity: 1,
      subaccounts,
      trial_active: !org.stripe_subscription_id && Boolean(org.trial_ends_at) && new Date(org.trial_ends_at as string).getTime() > Date.now(),
      plan_price_eur,
      paid_by: parent ? { id: parent.id, name: parent.name } : null,
      credits,
      payments,
    };
  }

  // ---------------------------------------------------------------------------
  // Acciones del cliente
  // ---------------------------------------------------------------------------

  /** Inicia el Checkout de suscripción (con prueba si la org nunca la tuvo). */
  async startSubscription(ctx: AuthContext): Promise<{ url: string }> {
    this.assertAdmin(ctx);
    const org = await this.org(ctx.organizationId);
    this.assertPaysItself(org);
    if (org.stripe_subscription_id && org.subscription_status && org.subscription_status !== 'canceled') {
      throw new BadRequestException('Esta organización ya tiene una suscripción activa');
    }
    const { trial_days } = await this.settings.getBilling();
    const customerId = await this.ensureCustomer(org, ctx.email);
    // La prueba solo se concede una vez: si ya la tuvo (alta en modo prueba) o ya
    // tuvo suscripción, el Checkout cobra desde el primer día.
    const trialDays = org.trial_ends_at || org.stripe_subscription_id ? null : trial_days;
    const session = await this.gateway.createSubscriptionCheckout({
      customerId,
      priceId: this.priceSetter,
      quantity: 1,
      trialDays,
      successUrl: `${this.webUrl}/dashboard/facturacion?checkout=ok`,
      cancelUrl: `${this.webUrl}/dashboard/facturacion?checkout=cancel`,
      metadata: { organization_id: org.id, kind: 'subscription' },
    });
    return { url: session.url };
  }

  /** Portal de Stripe: cambiar tarjeta, ver facturas, cancelar. */
  async portal(ctx: AuthContext): Promise<{ url: string }> {
    this.assertAdmin(ctx);
    const org = await this.org(ctx.organizationId);
    this.assertPaysItself(org);
    if (!org.stripe_customer_id) throw new BadRequestException('Esta organización aún no tiene datos de pago');
    return this.gateway.createPortalSession(org.stripe_customer_id, `${this.webUrl}/dashboard/facturacion`);
  }

  /** Recarga de créditos (pago único). */
  async topup(ctx: AuthContext, amountEur: number): Promise<{ url: string }> {
    this.assertAdmin(ctx);
    if (!Number.isFinite(amountEur) || amountEur < 10 || amountEur > 5000) {
      throw new BadRequestException('El importe debe estar entre 10 y 5000 €');
    }
    const org = await this.org(ctx.organizationId);
    if (org.billing_mode === 'legacy') throw new BadRequestException('Esta cuenta no usa el sistema de créditos');
    // Las subcuentas recargan contra el cliente de Stripe de la agencia.
    const payer = org.billing_mode === 'agency_child' && org.parent_organization_id ? await this.org(org.parent_organization_id) : org;
    const customerId = await this.ensureCustomer(payer, ctx.email);
    const session = await this.gateway.createTopupCheckout({
      customerId,
      amountCents: Math.round(amountEur * 100),
      description: `Recarga de créditos · ${org.name}`,
      successUrl: `${this.webUrl}/dashboard/facturacion?topup=ok`,
      cancelUrl: `${this.webUrl}/dashboard/facturacion?topup=cancel`,
      metadata: { organization_id: org.id, kind: 'topup', payer_organization_id: payer.id },
    });
    return { url: session.url };
  }

  /**
   * Compatibilidad: ajusta la cantidad facturada de una agencia que aún tuviera
   * subcuentas en modo `agency_child` (la agencia pagaba por ellas). Con el
   * modelo actual cada subcuenta paga lo suyo y esto no se invoca.
   */
  async syncAgencyQuantity(agencyId: string): Promise<void> {
    const org = await this.org(agencyId);
    if (org.kind !== 'agency' || !org.stripe_subscription_item_id) return;
    const { count } = await this.supabase.admin
      .from('organizations')
      .select('id', { count: 'exact', head: true })
      .eq('parent_organization_id', agencyId)
      .eq('billing_mode', 'agency_child');
    const quantity = Math.max(1, count ?? 0);
    try {
      await this.gateway.updateSubscriptionQuantity(org.stripe_subscription_item_id, quantity);
    } catch (err) {
      this.logger.error(`No se pudo actualizar la cantidad de la agencia ${agencyId}: ${String(err)}`);
      void this.errors.log({ source: 'billing', message: `Cantidad de suscripción no actualizada: ${String(err)}`, organizationId: agencyId });
    }
  }

  // ---------------------------------------------------------------------------
  // Webhooks
  // ---------------------------------------------------------------------------

  /** Verifica la firma y procesa el evento. Siempre responde rápido a Stripe. */
  async handleWebhook(rawBody: Buffer, signature: string | undefined): Promise<{ received: true }> {
    let event: Stripe.Event;
    try {
      event = this.gateway.constructEvent(rawBody, signature);
    } catch (err) {
      throw new ForbiddenException(`Firma de webhook inválida: ${String(err)}`);
    }
    await this.handleEvent(event);
    return { received: true };
  }

  async handleEvent(event: Stripe.Event): Promise<void> {
    try {
      switch (event.type) {
        case 'checkout.session.completed':
          await this.onCheckoutCompleted(event.data.object);
          break;
        case 'customer.subscription.created':
        case 'customer.subscription.updated':
          await this.onSubscription(event.data.object);
          break;
        case 'customer.subscription.deleted':
          await this.onSubscriptionDeleted(event.data.object);
          break;
        case 'invoice.paid':
          await this.onInvoicePaid(event.data.object);
          break;
        case 'invoice.payment_failed':
          await this.onInvoiceFailed(event.data.object);
          break;
        default:
          this.logger.debug(`Evento Stripe ignorado: ${event.type}`);
      }
    } catch (err) {
      this.logger.error(`Error procesando ${event.type} (${event.id}): ${String(err)}`);
      void this.errors.log({ source: 'stripe', message: `Webhook ${event.type}: ${String(err)}`, detail: { eventId: event.id } });
      throw err;
    }
  }

  private async onCheckoutCompleted(session: Stripe.Checkout.Session) {
    const orgId = session.metadata?.organization_id;
    if (!orgId) return;
    if (session.mode === 'subscription') {
      await this.supabase.admin
        .from('organizations')
        .update({
          stripe_customer_id: typeof session.customer === 'string' ? session.customer : session.customer?.id ?? null,
          stripe_subscription_id: typeof session.subscription === 'string' ? session.subscription : session.subscription?.id ?? null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', orgId);
      return;
    }
    if (session.mode === 'payment' && session.metadata?.kind === 'topup') {
      const amount = (session.amount_total ?? 0) / 100;
      const ref = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? session.id;
      const payment = await this.recordPayment({
        orgId,
        amount,
        currency: (session.currency ?? 'eur').toUpperCase(),
        kind: 'topup',
        externalId: ref,
        note: 'Recarga de créditos',
      });
      if (payment) await this.credits.topup(orgId, amount, ref);
    }
  }

  private async onSubscription(sub: Stripe.Subscription) {
    const orgId = sub.metadata?.organization_id ?? (await this.orgIdBySubscription(sub.id));
    if (!orgId) {
      this.logger.warn(`Suscripción ${sub.id} sin organización asociada`);
      return;
    }
    const item = sub.items?.data?.[0];
    const periodEnd = item?.current_period_end ? new Date(item.current_period_end * 1000).toISOString() : null;
    const trialEnd = sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null;
    const org = await this.org(orgId);
    const wasTrialing = org.subscription_status === 'trialing';

    const patch: Record<string, unknown> = {
      stripe_subscription_id: sub.id,
      stripe_subscription_item_id: item?.id ?? org.stripe_subscription_item_id,
      stripe_customer_id: typeof sub.customer === 'string' ? sub.customer : sub.customer?.id ?? org.stripe_customer_id,
      subscription_status: sub.status,
      next_charge_at: periodEnd,
      updated_at: new Date().toISOString(),
    };
    if (trialEnd) patch.trial_ends_at = trialEnd;
    // Activa la organización mientras Stripe la dé por buena; la suspensión por
    // impago la decide el cron tras los días de gracia.
    if (sub.status === 'trialing' || sub.status === 'active') patch.status = 'active';
    if (sub.status === 'canceled' || sub.status === 'unpaid' || sub.status === 'incomplete_expired') patch.status = 'suspended';
    await this.supabase.admin.from('organizations').update(patch).eq('id', orgId);
    await this.propagateToChildren(orgId, patch.status as string | undefined);

    // Créditos de prueba al empezar el trial (una sola vez).
    if (sub.status === 'trialing' && !wasTrialing) await this.credits.grantTrial(orgId);
  }

  private async onSubscriptionDeleted(sub: Stripe.Subscription) {
    const orgId = sub.metadata?.organization_id ?? (await this.orgIdBySubscription(sub.id));
    if (!orgId) return;
    await this.supabase.admin
      .from('organizations')
      .update({ subscription_status: 'canceled', status: 'suspended', updated_at: new Date().toISOString() })
      .eq('id', orgId);
    await this.propagateToChildren(orgId, 'suspended');
  }

  private async onInvoicePaid(inv: Stripe.Invoice) {
    const subId = this.invoiceSubscriptionId(inv);
    const orgId = inv.parent?.subscription_details?.metadata?.organization_id ?? (subId ? await this.orgIdBySubscription(subId) : null);
    if (!orgId) return;
    if (!(inv.amount_paid > 0)) return; // factura a 0 (inicio de prueba): nada que registrar
    const line = inv.lines?.data?.[0];
    const payment = await this.recordPayment({
      orgId,
      amount: inv.amount_paid / 100,
      currency: inv.currency.toUpperCase(),
      kind: 'subscription',
      externalId: inv.id,
      invoiceId: inv.id,
      invoiceUrl: inv.hosted_invoice_url ?? null,
      periodStart: line?.period?.start ? new Date(line.period.start * 1000) : null,
      periodEnd: line?.period?.end ? new Date(line.period.end * 1000) : null,
    });
    if (!payment) return; // ya procesada

    const org = await this.org(orgId);
    await this.supabase.admin
      .from('organizations')
      .update({ status: 'active', subscription_status: 'active', updated_at: new Date().toISOString() })
      .eq('id', orgId);

    // Créditos incluidos en el plan para la cuenta que paga (y, por
    // compatibilidad, a las subcuentas `agency_child` que pagara la agencia).
    await this.credits.grantMonthly(orgId, inv.id);
    if (org.kind === 'agency') {
      const children = await this.children(orgId, 'agency_child');
      for (const child of children) await this.credits.grantMonthly(child.id, `${inv.id}:${child.id}`);
      await this.propagateToChildren(orgId, 'active');
    }

    await this.recordAffiliateCommission(org, payment.id, inv, line);
  }

  private async onInvoiceFailed(inv: Stripe.Invoice) {
    const subId = this.invoiceSubscriptionId(inv);
    const orgId = inv.parent?.subscription_details?.metadata?.organization_id ?? (subId ? await this.orgIdBySubscription(subId) : null);
    if (!orgId) return;
    const org = await this.org(orgId);
    const { past_due_grace_days } = await this.settings.getBilling();
    await this.supabase.admin
      .from('organizations')
      .update({ subscription_status: 'past_due', updated_at: new Date().toISOString() })
      .eq('id', orgId);
    void this.errors.log({ level: 'warn', source: 'stripe', message: `Pago fallido de ${org.name}`, organizationId: orgId, detail: { invoice: inv.id } });
    await this.credits.notifyAdmins(
      org,
      'payment_failed',
      paymentFailed({ organizationName: org.name, graceDays: past_due_grace_days, portalUrl: `${this.webUrl}/dashboard/facturacion` }),
    );
  }

  /**
   * Cron diario. Suspende (solo `billing_mode = 'stripe'`):
   *   1. organizaciones con pago pendiente más allá del periodo de gracia;
   *   2. pruebas sin tarjeta vencidas sin suscripción.
   * Además avisa por correo a las pruebas que terminan en ≤ 3 días.
   */
  async suspendOverdue(): Promise<number> {
    const { past_due_grace_days, plan_price_eur } = await this.settings.getBilling();
    const cutoff = new Date(Date.now() - past_due_grace_days * 86_400_000).toISOString();
    const nowIso = new Date().toISOString();
    const [{ data: overdue }, { data: expired }, { data: ending }] = await Promise.all([
      this.supabase.admin
        .from('organizations')
        .select('id, name')
        .eq('billing_mode', 'stripe')
        .eq('status', 'active')
        .in('subscription_status', ['past_due', 'unpaid'])
        .lt('updated_at', cutoff),
      this.supabase.admin
        .from('organizations')
        .select('id, name')
        .eq('billing_mode', 'stripe')
        .eq('status', 'active')
        .is('stripe_subscription_id', null)
        .lt('trial_ends_at', nowIso),
      this.supabase.admin
        .from('organizations')
        .select('id, name, billing_email, trial_ends_at, credits_low_notified_at')
        .eq('billing_mode', 'stripe')
        .eq('status', 'active')
        .is('stripe_subscription_id', null)
        .gte('trial_ends_at', nowIso)
        .lte('trial_ends_at', new Date(Date.now() + 3 * 86_400_000).toISOString()),
    ]);
    let n = 0;
    for (const o of overdue ?? []) {
      await this.supabase.admin.from('organizations').update({ status: 'suspended' }).eq('id', o.id as string);
      await this.propagateToChildren(o.id as string, 'suspended');
      void this.errors.log({ level: 'warn', source: 'billing', message: `Organización suspendida por impago: ${String(o.name)}`, organizationId: o.id as string });
      n++;
    }
    for (const o of expired ?? []) {
      await this.supabase.admin.from('organizations').update({ status: 'suspended', updated_at: nowIso }).eq('id', o.id as string);
      void this.errors.log({ level: 'warn', source: 'billing', message: `Prueba terminada sin suscripción: ${String(o.name)}`, organizationId: o.id as string });
      n++;
    }
    // Aviso de fin de prueba (una vez: reutilizamos credits_low_notified_at como marca del aviso).
    for (const o of ending ?? []) {
      if (o.credits_low_notified_at) continue;
      const daysLeft = Math.max(1, Math.ceil((new Date(o.trial_ends_at as string).getTime() - Date.now()) / 86_400_000));
      await this.credits.notifyAdmins(
        { id: o.id as string, billing_email: (o.billing_email as string | null) ?? null },
        'trial_ending',
        trialEnding({ organizationName: o.name as string, daysLeft, priceEur: plan_price_eur, portalUrl: `${this.webUrl}/dashboard/facturacion` }),
      );
      await this.supabase.admin.from('organizations').update({ credits_low_notified_at: nowIso }).eq('id', o.id as string);
    }
    return n;
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  async org(orgId: string): Promise<OrgBilling> {
    const { data, error } = await this.supabase.admin.from('organizations').select(ORG_COLS).eq('id', orgId).maybeSingle();
    if (error) throw error;
    if (!data) throw new BadRequestException('Organización no encontrada');
    const row = data as Record<string, unknown>;
    return {
      id: row.id as string,
      name: row.name as string,
      kind: ((row.kind as string | null) ?? 'client') as 'client' | 'agency',
      status: (row.status as string | null) ?? 'active',
      billing_mode: ((row.billing_mode as string | null) ?? 'legacy') as BillingMode,
      billing_email: (row.billing_email as string | null) ?? null,
      parent_organization_id: (row.parent_organization_id as string | null) ?? null,
      stripe_customer_id: (row.stripe_customer_id as string | null) ?? null,
      stripe_subscription_id: (row.stripe_subscription_id as string | null) ?? null,
      stripe_subscription_item_id: (row.stripe_subscription_item_id as string | null) ?? null,
      subscription_status: (row.subscription_status as string | null) ?? null,
      trial_ends_at: (row.trial_ends_at as string | null) ?? null,
      next_charge_at: (row.next_charge_at as string | null) ?? null,
      referred_by_organization_id: (row.referred_by_organization_id as string | null) ?? null,
      affiliate_code: (row.affiliate_code as string | null) ?? null,
    };
  }

  private assertAdmin(ctx: AuthContext) {
    if (ctx.role !== 'admin' && !ctx.isPlatformAdmin) throw new ForbiddenException('Solo un administrador puede gestionar el pago');
  }

  private assertPaysItself(org: OrgBilling) {
    if (org.billing_mode === 'legacy') throw new BadRequestException('Esta cuenta no usa el cobro automático');
    if (org.billing_mode === 'agency_child') throw new BadRequestException('La suscripción de esta subcuenta la gestiona la agencia');
  }

  private async ensureCustomer(org: OrgBilling, email: string | null): Promise<string> {
    if (org.stripe_customer_id) return org.stripe_customer_id;
    const id = await this.gateway.createCustomer({
      email: org.billing_email ?? email,
      name: org.name,
      metadata: { organization_id: org.id },
    });
    await this.supabase.admin.from('organizations').update({ stripe_customer_id: id }).eq('id', org.id);
    org.stripe_customer_id = id;
    return id;
  }

  private async orgIdBySubscription(subId: string): Promise<string | null> {
    const { data } = await this.supabase.admin.from('organizations').select('id').eq('stripe_subscription_id', subId).maybeSingle();
    return (data?.id as string | undefined) ?? null;
  }

  private invoiceSubscriptionId(inv: Stripe.Invoice): string | null {
    const s = inv.parent?.subscription_details?.subscription;
    return typeof s === 'string' ? s : s?.id ?? null;
  }

  async children(agencyId: string, billingMode?: string): Promise<Array<{ id: string; name: string }>> {
    let q = this.supabase.admin.from('organizations').select('id, name').eq('parent_organization_id', agencyId);
    if (billingMode) q = q.eq('billing_mode', billingMode);
    const { data } = await q;
    return data ?? [];
  }

  private async childCount(agencyId: string): Promise<number> {
    const { count } = await this.supabase.admin
      .from('organizations')
      .select('id', { count: 'exact', head: true })
      .eq('parent_organization_id', agencyId);
    return count ?? 0;
  }

  /** Las subcuentas siguen el estado (activa/suspendida) de su agencia. */
  private async propagateToChildren(agencyId: string, status: string | undefined) {
    if (!status) return;
    await this.supabase.admin
      .from('organizations')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('parent_organization_id', agencyId)
      .eq('billing_mode', 'agency_child');
  }

  private async payments(orgId: string) {
    const { data } = await this.supabase.admin
      .from('payments')
      .select('id, amount_usd, currency, kind, status, period_start, period_end, invoice_url, created_at')
      .eq('organization_id', orgId)
      .order('created_at', { ascending: false })
      .limit(24);
    return (data ?? []).map((p) => ({
      id: p.id as string,
      amount: Number(p.amount_usd),
      currency: p.currency as string,
      kind: (p.kind as string) ?? 'manual',
      status: p.status as string,
      period_start: (p.period_start as string | null) ?? null,
      period_end: (p.period_end as string | null) ?? null,
      invoice_url: (p.invoice_url as string | null) ?? null,
      created_at: p.created_at as string,
    }));
  }

  /** Inserta el pago si no existe (idempotente por external_id). Devuelve null si ya estaba. */
  private async recordPayment(p: {
    orgId: string;
    amount: number;
    currency: string;
    kind: 'subscription' | 'topup';
    externalId: string;
    invoiceId?: string;
    invoiceUrl?: string | null;
    periodStart?: Date | null;
    periodEnd?: Date | null;
    note?: string;
  }): Promise<{ id: string } | null> {
    const { data: existing } = await this.supabase.admin.from('payments').select('id').eq('external_id', p.externalId).maybeSingle();
    if (existing) return null;
    const { data, error } = await this.supabase.admin
      .from('payments')
      .insert({
        organization_id: p.orgId,
        // Columna heredada "amount_usd": guarda el importe en la moneda indicada en `currency`.
        amount_usd: p.amount,
        currency: p.currency,
        method: 'stripe',
        status: 'paid',
        kind: p.kind,
        external_id: p.externalId,
        stripe_invoice_id: p.invoiceId ?? null,
        invoice_url: p.invoiceUrl ?? null,
        period_start: p.periodStart ? p.periodStart.toISOString().slice(0, 10) : null,
        period_end: p.periodEnd ? p.periodEnd.toISOString().slice(0, 10) : null,
        note: p.note ?? null,
      })
      .select('id')
      .single();
    if (error) throw error;
    return { id: data.id as string };
  }

  /** Comisión de afiliado por cada mes pagado de una organización referida. */
  private async recordAffiliateCommission(
    org: OrgBilling,
    paymentId: string,
    inv: Stripe.Invoice,
    line: Stripe.InvoiceLineItem | undefined,
  ) {
    if (!org.referred_by_organization_id) return;
    const { affiliate_commission_eur } = await this.settings.getBilling();
    const quantity = Math.max(1, Number(line?.quantity ?? 1));
    const { error } = await this.supabase.admin.from('affiliate_commissions').insert({
      affiliate_organization_id: org.referred_by_organization_id,
      referred_organization_id: org.id,
      payment_id: paymentId,
      amount: affiliate_commission_eur * quantity,
      currency: inv.currency.toUpperCase(),
      status: 'pending',
      period_start: line?.period?.start ? new Date(line.period.start * 1000).toISOString().slice(0, 10) : null,
      period_end: line?.period?.end ? new Date(line.period.end * 1000).toISOString().slice(0, 10) : null,
    });
    // Índice único por payment_id: si ya existe, no pasa nada.
    if (error && !/duplicate|unique/i.test(error.message)) throw error;
  }
}
