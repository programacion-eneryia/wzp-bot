import type Stripe from 'stripe';
import { MockStripe } from './stripe.gateway';

describe('MockStripe', () => {
  function setup() {
    const events: Stripe.Event[] = [];
    const gw = new MockStripe(async (e) => {
      events.push(e);
    });
    return { gw, events };
  }

  it('suscripción con prueba: checkout + subscription trialing, sin factura pagada', async () => {
    const { gw, events } = setup();
    const res = await gw.createSubscriptionCheckout({
      customerId: 'cus_1',
      priceId: 'price_x',
      quantity: 1,
      trialDays: 30,
      successUrl: 'https://app/ok',
      cancelUrl: 'https://app/ko',
      metadata: { organization_id: 'org-1', kind: 'subscription' },
    });
    expect(res.url).toBe('https://app/ok');
    expect(events.map((e) => e.type)).toEqual(['checkout.session.completed', 'customer.subscription.created']);
    const sub = events[1].data.object as Stripe.Subscription;
    expect(sub.status).toBe('trialing');
    expect(sub.trial_end).toBeGreaterThan(Date.now() / 1000 + 29 * 86_400);
    expect(sub.metadata.organization_id).toBe('org-1');
    expect(sub.items.data[0].quantity).toBe(1);
  });

  it('suscripción sin prueba: además emite invoice.paid con el importe por cantidad', async () => {
    const { gw, events } = setup();
    await gw.createSubscriptionCheckout({
      customerId: 'cus_1',
      priceId: 'price_x',
      quantity: 3,
      trialDays: null,
      successUrl: 'https://app/ok',
      cancelUrl: 'https://app/ko',
      metadata: { organization_id: 'org-agency', kind: 'subscription' },
    });
    expect(events.map((e) => e.type)).toEqual([
      'checkout.session.completed',
      'customer.subscription.created',
      'invoice.paid',
    ]);
    const inv = events[2].data.object as Stripe.Invoice;
    expect(inv.amount_paid).toBe(3 * 45_000);
    expect(inv.parent?.subscription_details?.metadata?.organization_id).toBe('org-agency');
  });

  it('recarga: checkout.session.completed en modo payment con el importe', async () => {
    const { gw, events } = setup();
    await gw.createTopupCheckout({
      customerId: 'cus_1',
      amountCents: 5000,
      description: 'Recarga',
      successUrl: 'https://app/ok',
      cancelUrl: 'https://app/ko',
      metadata: { organization_id: 'org-1', kind: 'topup' },
    });
    const s = events[0].data.object as Stripe.Checkout.Session;
    expect(events[0].type).toBe('checkout.session.completed');
    expect(s.mode).toBe('payment');
    expect(s.amount_total).toBe(5000);
    expect(typeof s.payment_intent).toBe('string');
  });

  it('cambiar cantidad emite subscription.updated con la nueva cantidad', async () => {
    const { gw, events } = setup();
    await gw.createSubscriptionCheckout({
      customerId: 'cus_1',
      priceId: 'price_x',
      quantity: 1,
      trialDays: 30,
      successUrl: 'https://app/ok',
      cancelUrl: 'https://app/ko',
      metadata: { organization_id: 'org-1' },
    });
    const sub = events[1].data.object as Stripe.Subscription;
    events.length = 0;
    await gw.updateSubscriptionQuantity(sub.items.data[0].id, 4);
    expect(events[0].type).toBe('customer.subscription.updated');
    expect((events[0].data.object as Stripe.Subscription).items.data[0].quantity).toBe(4);
  });

  it('constructEvent acepta el JSON sin firma (modo local)', () => {
    const { gw } = setup();
    const ev = gw.constructEvent(Buffer.from(JSON.stringify({ id: 'evt_1', type: 'invoice.paid', data: { object: {} } })));
    expect(ev.type).toBe('invoice.paid');
  });
});
