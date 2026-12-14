import { Logger } from '@nestjs/common';
import Stripe from 'stripe';
import { randomUUID } from 'node:crypto';

/**
 * Capa fina sobre Stripe. Toda la app habla con esta interfaz, nunca con el
 * SDK directamente, para que:
 *   - sin claves (`STRIPE_SECRET_KEY` vacía o de prueba "sk_mock") funcione un
 *     `MockStripe` que simula el flujo completo en local, y
 *   - cuando lleguen las claves reales solo haya que rellenar el .env.
 *
 * Referencia: https://docs.stripe.com/api (SDK stripe-node v23).
 */

export type CheckoutResult = { id: string; url: string };

export type SubscriptionCheckoutInput = {
  customerId: string;
  priceId: string;
  quantity: number;
  /** Días de prueba. Con `payment_method_collection: 'always'` se pide tarjeta aunque haya trial. */
  trialDays: number | null;
  successUrl: string;
  cancelUrl: string;
  metadata: Record<string, string>;
};

export type TopupCheckoutInput = {
  customerId: string;
  /** Importe en céntimos de EUR. */
  amountCents: number;
  description: string;
  successUrl: string;
  cancelUrl: string;
  metadata: Record<string, string>;
};

export interface StripeGateway {
  readonly mode: 'live' | 'mock';
  createCustomer(input: { email: string | null; name: string; metadata: Record<string, string> }): Promise<string>;
  createSubscriptionCheckout(input: SubscriptionCheckoutInput): Promise<CheckoutResult>;
  createTopupCheckout(input: TopupCheckoutInput): Promise<CheckoutResult>;
  createPortalSession(customerId: string, returnUrl: string): Promise<{ url: string }>;
  /** Cambia la cantidad (nº de subcuentas) con prorrateo. */
  updateSubscriptionQuantity(subscriptionItemId: string, quantity: number): Promise<void>;
  cancelSubscription(subscriptionId: string): Promise<void>;
  /** Verifica la firma del webhook y devuelve el evento. Lanza si no es válido. */
  constructEvent(rawBody: Buffer, signature: string | undefined): Stripe.Event;
}

// -----------------------------------------------------------------------------

export class LiveStripe implements StripeGateway {
  readonly mode = 'live' as const;
  private readonly stripe: Stripe;

  constructor(
    secretKey: string,
    private readonly webhookSecret: string | null,
  ) {
    this.stripe = new Stripe(secretKey, { typescript: true });
  }

  async createCustomer(input: { email: string | null; name: string; metadata: Record<string, string> }) {
    const c = await this.stripe.customers.create({
      email: input.email ?? undefined,
      name: input.name,
      metadata: input.metadata,
    });
    return c.id;
  }

  async createSubscriptionCheckout(input: SubscriptionCheckoutInput): Promise<CheckoutResult> {
    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: input.customerId,
      line_items: [{ price: input.priceId, quantity: input.quantity }],
      // Tarjeta obligatoria aunque haya prueba gratuita; si al terminar la
      // prueba no hay tarjeta, la suscripción se cancela sola.
      payment_method_collection: 'always',
      subscription_data: {
        metadata: input.metadata,
        ...(input.trialDays
          ? {
              trial_period_days: input.trialDays,
              trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
            }
          : {}),
      },
      allow_promotion_codes: true,
      billing_address_collection: 'auto',
      tax_id_collection: { enabled: true },
      // Con cliente ya creado, Stripe exige permitir actualizar nombre/dirección
      // para poder recoger el NIF/CIF en el checkout.
      customer_update: { name: 'auto', address: 'auto' },
      automatic_tax: { enabled: false },
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      metadata: input.metadata,
      locale: 'es',
    });
    if (!session.url) throw new Error('Stripe no devolvió URL de checkout');
    return { id: session.id, url: session.url };
  }

  async createTopupCheckout(input: TopupCheckoutInput): Promise<CheckoutResult> {
    const session = await this.stripe.checkout.sessions.create({
      mode: 'payment',
      customer: input.customerId,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'eur',
            unit_amount: input.amountCents,
            product_data: { name: input.description },
          },
        },
      ],
      invoice_creation: { enabled: true },
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      metadata: input.metadata,
      payment_intent_data: { metadata: input.metadata },
      locale: 'es',
    });
    if (!session.url) throw new Error('Stripe no devolvió URL de checkout');
    return { id: session.id, url: session.url };
  }

  async createPortalSession(customerId: string, returnUrl: string) {
    const s = await this.stripe.billingPortal.sessions.create({ customer: customerId, return_url: returnUrl });
    return { url: s.url };
  }

  async updateSubscriptionQuantity(subscriptionItemId: string, quantity: number) {
    await this.stripe.subscriptionItems.update(subscriptionItemId, {
      quantity,
      proration_behavior: 'create_prorations',
    });
  }

  async cancelSubscription(subscriptionId: string) {
    await this.stripe.subscriptions.cancel(subscriptionId);
  }

  constructEvent(rawBody: Buffer, signature: string | undefined): Stripe.Event {
    if (!this.webhookSecret) throw new Error('STRIPE_WEBHOOK_SECRET no configurado');
    if (!signature) throw new Error('Falta la cabecera stripe-signature');
    return this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
  }
}

// -----------------------------------------------------------------------------

/**
 * Simulación local de Stripe. No llama a ningún servicio: genera ids
 * `mock_*`, devuelve como URL de checkout la propia `success_url` y entrega
 * los eventos que Stripe habría mandado por webhook a través de `onEvent`,
 * para que el resto del sistema (pagos, créditos, estado de la organización)
 * se ejerza por el MISMO camino que en producción.
 */
export class MockStripe implements StripeGateway {
  readonly mode = 'mock' as const;
  private readonly logger = new Logger('MockStripe');
  private readonly subscriptions = new Map<string, { itemId: string; quantity: number; customer: string }>();

  constructor(private readonly onEvent: (event: Stripe.Event) => Promise<void>) {
    this.logger.warn('Stripe en modo simulado: no se cobra nada. Configura STRIPE_SECRET_KEY para el modo real.');
  }

  async createCustomer(input: { email: string | null; name: string }) {
    const id = `cus_mock_${randomUUID().slice(0, 8)}`;
    this.logger.log(`[mock] cliente ${id} (${input.name} <${input.email ?? '-'}>)`);
    return id;
  }

  async createSubscriptionCheckout(input: SubscriptionCheckoutInput): Promise<CheckoutResult> {
    const subId = `sub_mock_${randomUUID().slice(0, 8)}`;
    const itemId = `si_mock_${randomUUID().slice(0, 8)}`;
    const sessionId = `cs_mock_${randomUUID().slice(0, 8)}`;
    this.subscriptions.set(subId, { itemId, quantity: input.quantity, customer: input.customerId });
    const now = Math.floor(Date.now() / 1000);
    const trialEnd = input.trialDays ? now + input.trialDays * 86_400 : null;
    const periodEnd = trialEnd ?? now + 30 * 86_400;

    const subscription = {
      id: subId,
      object: 'subscription',
      customer: input.customerId,
      status: trialEnd ? 'trialing' : 'active',
      trial_end: trialEnd,
      cancel_at_period_end: false,
      metadata: input.metadata,
      items: { object: 'list', data: [{ id: itemId, quantity: input.quantity, current_period_end: periodEnd, price: { id: input.priceId } }] },
    };

    this.logger.log(`[mock] checkout suscripción ${sessionId} → ${subId} (${input.quantity} ud., trial ${input.trialDays ?? 0} días)`);
    // Lo que Stripe mandaría tras pagar/aceptar el checkout:
    await this.emit('checkout.session.completed', {
      id: sessionId,
      object: 'checkout.session',
      mode: 'subscription',
      customer: input.customerId,
      subscription: subId,
      metadata: input.metadata,
    });
    await this.emit('customer.subscription.created', subscription);
    if (!trialEnd) {
      await this.emit('invoice.paid', this.invoice(subId, input.customerId, input.quantity * 45_000, input.metadata, now, periodEnd));
    }
    return { id: sessionId, url: input.successUrl };
  }

  async createTopupCheckout(input: TopupCheckoutInput): Promise<CheckoutResult> {
    const sessionId = `cs_mock_${randomUUID().slice(0, 8)}`;
    const piId = `pi_mock_${randomUUID().slice(0, 8)}`;
    this.logger.log(`[mock] checkout recarga ${sessionId}: ${(input.amountCents / 100).toFixed(2)} €`);
    await this.emit('checkout.session.completed', {
      id: sessionId,
      object: 'checkout.session',
      mode: 'payment',
      customer: input.customerId,
      payment_intent: piId,
      amount_total: input.amountCents,
      currency: 'eur',
      metadata: input.metadata,
    });
    return { id: sessionId, url: input.successUrl };
  }

  async createPortalSession(_customerId: string, returnUrl: string) {
    return { url: `${returnUrl}${returnUrl.includes('?') ? '&' : '?'}portal=mock` };
  }

  async updateSubscriptionQuantity(subscriptionItemId: string, quantity: number) {
    for (const [subId, s] of this.subscriptions) {
      if (s.itemId === subscriptionItemId) {
        s.quantity = quantity;
        this.logger.log(`[mock] ${subId} → cantidad ${quantity}`);
        await this.emit('customer.subscription.updated', {
          id: subId,
          object: 'subscription',
          customer: s.customer,
          status: 'active',
          trial_end: null,
          cancel_at_period_end: false,
          metadata: {},
          items: { object: 'list', data: [{ id: s.itemId, quantity, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400 }] },
        });
        return;
      }
    }
    this.logger.log(`[mock] cantidad ${quantity} en ${subscriptionItemId} (desconocido en esta instancia)`);
  }

  async cancelSubscription(subscriptionId: string) {
    const s = this.subscriptions.get(subscriptionId);
    this.subscriptions.delete(subscriptionId);
    await this.emit('customer.subscription.deleted', {
      id: subscriptionId,
      object: 'subscription',
      customer: s?.customer ?? 'cus_mock',
      status: 'canceled',
      trial_end: null,
      cancel_at_period_end: false,
      metadata: {},
      items: { object: 'list', data: [] },
    });
  }

  constructEvent(rawBody: Buffer): Stripe.Event {
    // Sin firma: en local aceptamos el JSON tal cual (útil con `stripe trigger`).
    return JSON.parse(rawBody.toString('utf8')) as Stripe.Event;
  }

  /** Simula un pago fallido de la suscripción (para probar avisos y suspensión). */
  async simulatePaymentFailed(subscriptionId: string, customerId: string, metadata: Record<string, string>) {
    const now = Math.floor(Date.now() / 1000);
    await this.emit('invoice.payment_failed', this.invoice(subscriptionId, customerId, 45_000, metadata, now, now + 30 * 86_400, 0));
  }

  /** Simula la renovación mensual pagada. */
  async simulateRenewal(subscriptionId: string, customerId: string, quantity: number, metadata: Record<string, string>) {
    const now = Math.floor(Date.now() / 1000);
    await this.emit('invoice.paid', this.invoice(subscriptionId, customerId, quantity * 45_000, metadata, now, now + 30 * 86_400));
  }

  private invoice(
    subId: string,
    customer: string,
    amountCents: number,
    metadata: Record<string, string>,
    periodStart: number,
    periodEnd: number,
    amountPaid = amountCents,
  ) {
    return {
      id: `in_mock_${randomUUID().slice(0, 8)}`,
      object: 'invoice',
      customer,
      status: amountPaid > 0 ? 'paid' : 'open',
      amount_due: amountCents,
      amount_paid: amountPaid,
      currency: 'eur',
      hosted_invoice_url: null,
      parent: { type: 'subscription_details', subscription_details: { subscription: subId, metadata } },
      lines: { object: 'list', data: [{ period: { start: periodStart, end: periodEnd } }] },
    };
  }

  private async emit(type: string, object: Record<string, unknown>) {
    const event = {
      id: `evt_mock_${randomUUID().slice(0, 8)}`,
      object: 'event',
      type,
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: { object },
    } as unknown as Stripe.Event;
    await this.onEvent(event);
  }
}
