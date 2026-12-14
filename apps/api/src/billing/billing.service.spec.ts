import type Stripe from 'stripe';
import { BillingService } from './billing.service';
import { CreditsService } from './credits.service';
import { MockStripe } from './stripe.gateway';
import { DEFAULT_BILLING_SETTINGS } from '../platform/platform-settings.service';

/**
 * Supabase en memoria, suficiente para las consultas de BillingService y
 * CreditsService (from().select/insert/update + filtros + rpc credit_apply).
 */
class FakeSupabase {
  tables: Record<string, Record<string, unknown>[]> = {
    organizations: [],
    payments: [],
    credit_ledger: [],
    affiliate_commissions: [],
    memberships: [],
    ai_usage: [],
  };
  get admin() {
    const tables = this.tables;
    return {
      from: (table: string) => new FakeQuery(tables, table),
      rpc: async (fn: string, args: Record<string, unknown>) => {
        if (fn !== 'credit_apply') throw new Error(`rpc ${fn}`);
        const org = tables.organizations.find((o) => o.id === args.p_org);
        if (!org) return { data: null, error: { message: 'organization not found' } };
        const dup =
          args.p_ref_id &&
          tables.credit_ledger.some(
            (l) => l.organization_id === args.p_org && l.reason === args.p_reason && l.ref_type === args.p_ref_type && l.ref_id === args.p_ref_id,
          );
        if (!dup) {
          org.credit_balance = Number(org.credit_balance ?? 0) + Number(args.p_delta);
          tables.credit_ledger.push({
            id: `l${tables.credit_ledger.length + 1}`,
            organization_id: args.p_org,
            delta: args.p_delta,
            balance_after: org.credit_balance,
            reason: args.p_reason,
            ref_type: args.p_ref_type,
            ref_id: args.p_ref_id,
            note: args.p_note,
            created_at: new Date().toISOString(),
          });
        }
        return { data: org.credit_balance, error: null };
      },
    };
  }
}

class FakeQuery implements PromiseLike<{ data: unknown; error: null | { message: string; code?: string }; count?: number }> {
  private op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  private payload: Record<string, unknown> | Record<string, unknown>[] | null = null;
  private filters: ((r: Record<string, unknown>) => boolean)[] = [];
  private mode: 'single' | 'maybeSingle' | null = null;
  private head = false;
  private countMode = false;

  constructor(
    private readonly tables: Record<string, Record<string, unknown>[]>,
    private readonly table: string,
  ) {}

  select(_cols?: string, opts?: { count?: string; head?: boolean }) {
    if (this.op === 'select') this.op = 'select';
    if (opts?.count) this.countMode = true;
    if (opts?.head) this.head = true;
    return this;
  }
  insert(p: Record<string, unknown> | Record<string, unknown>[]) {
    this.op = 'insert';
    this.payload = p;
    return this;
  }
  update(p: Record<string, unknown>) {
    this.op = 'update';
    this.payload = p;
    return this;
  }
  upsert(p: Record<string, unknown>) {
    this.op = 'insert';
    this.payload = p;
    return this;
  }
  delete() {
    this.op = 'delete';
    return this;
  }
  eq(k: string, v: unknown) {
    this.filters.push((r) => r[k] === v);
    return this;
  }
  in(k: string, vs: unknown[]) {
    this.filters.push((r) => vs.includes(r[k]));
    return this;
  }
  is(k: string, v: unknown) {
    this.filters.push((r) => (v === null ? r[k] == null : r[k] === v));
    return this;
  }
  lt(k: string, v: string) {
    this.filters.push((r) => String(r[k]) < v);
    return this;
  }
  gte(k: string, v: string) {
    this.filters.push((r) => String(r[k]) >= v);
    return this;
  }
  lte(k: string, v: string) {
    this.filters.push((r) => r[k] != null && String(r[k]) <= v);
    return this;
  }
  ilike(k: string, v: string) {
    this.filters.push((r) => String(r[k]).toLowerCase() === v.toLowerCase());
    return this;
  }
  order() {
    return this;
  }
  limit() {
    return this;
  }
  maybeSingle() {
    this.mode = 'maybeSingle';
    return this;
  }
  single() {
    this.mode = 'single';
    return this;
  }

  private run() {
    const rows = this.tables[this.table] ?? (this.tables[this.table] = []);
    const matches = rows.filter((r) => this.filters.every((f) => f(r)));
    let data: unknown = null;
    if (this.op === 'insert') {
      const list = Array.isArray(this.payload) ? this.payload : [this.payload!];
      const inserted: Record<string, unknown>[] = list.map((p) => ({
        id: `${this.table.slice(0, 3)}_${rows.length + 1}`,
        created_at: new Date().toISOString(),
        ...p,
      }));
      if (this.table === 'affiliate_commissions' && inserted.some((i) => rows.some((r) => r.payment_id === i.payment_id))) {
        return { data: null, error: { message: 'duplicate key value violates unique constraint' } };
      }
      rows.push(...inserted);
      data = inserted;
    } else if (this.op === 'update') {
      for (const r of matches) Object.assign(r, this.payload);
      data = matches;
    } else if (this.op === 'delete') {
      for (const m of matches) rows.splice(rows.indexOf(m), 1);
      data = matches;
    } else {
      data = matches;
    }
    const arr = data as Record<string, unknown>[];
    if (this.mode === 'single') {
      if (arr.length !== 1) return { data: null, error: { message: `expected 1 row, got ${arr.length}` } };
      return { data: arr[0], error: null };
    }
    if (this.mode === 'maybeSingle') return { data: arr[0] ?? null, error: null };
    if (this.head) return { data: null, error: null, count: arr.length };
    return { data: arr, error: null, count: this.countMode ? arr.length : undefined };
  }

  then<R1, R2>(
    onfulfilled?: ((v: { data: unknown; error: null | { message: string }; count?: number }) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((e: unknown) => R2 | PromiseLike<R2>) | null,
  ) {
    return Promise.resolve(this.run()).then(onfulfilled as never, onrejected as never) as Promise<R1 | R2>;
  }
}

const settings = { getBilling: async () => ({ ...DEFAULT_BILLING_SETTINGS }) };
const sent: { to: string; template: string }[] = [];
const email = { send: async (p: { to: string; template: string }) => (sent.push(p), { ok: true }) };
const errors = { log: async () => undefined };
const config = { get: (k: string) => (k === 'WEB_URL' ? 'https://app.test' : k === 'STRIPE_SECRET_KEY' ? '' : undefined) };

function build() {
  const sb = new FakeSupabase();
  sb.tables.organizations.push(
    { id: 'legacy', name: 'Antigua', kind: 'client', status: 'active', billing_mode: 'legacy', credit_balance: 0, monthly_credit_grant: 0 },
    { id: 'aff', name: 'Afiliado', kind: 'client', status: 'active', billing_mode: 'legacy', affiliate_code: 'PEPE', credit_balance: 0 },
    {
      id: 'org1',
      name: 'Nueva',
      kind: 'client',
      status: 'suspended',
      billing_mode: 'stripe',
      billing_email: 'ana@nueva.test',
      credit_balance: 0,
      monthly_credit_grant: 0,
      referred_by_organization_id: 'aff',
      stripe_customer_id: null,
      stripe_subscription_id: null,
    },
  );
  sb.tables.memberships.push({ organization_id: 'org1', role: 'admin', profiles: { email: 'ana@nueva.test' } });
  const credits = new CreditsService(sb as never, settings as never, email as never, config as never);
  const billing = new BillingService(config as never, sb as never, settings as never, credits, email as never, errors as never);
  billing.onModuleInit();
  return { sb, credits, billing };
}

const ctx = (orgId: string) => ({ userId: 'u1', email: 'ana@nueva.test', accessToken: '', organizationId: orgId, role: 'admin' as const, isPlatformAdmin: false, memberships: [] });

describe('BillingService con MockStripe', () => {
  beforeEach(() => {
    sent.length = 0;
  });

  it('arranca en modo mock sin clave', () => {
    const { billing } = build();
    expect(billing.mode).toBe('mock');
    expect(billing.stripe).toBeInstanceOf(MockStripe);
  });

  it('checkout con prueba: activa la org, guarda la suscripción y concede créditos de prueba', async () => {
    const { sb, billing } = build();
    const { url } = await billing.startSubscription(ctx('org1'));
    expect(url).toContain('/dashboard/facturacion?checkout=ok');
    const org = sb.tables.organizations.find((o) => o.id === 'org1')!;
    expect(org.status).toBe('active');
    expect(org.subscription_status).toBe('trialing');
    expect(String(org.stripe_subscription_id)).toMatch(/^sub_mock_/);
    expect(org.trial_ends_at).toBeTruthy();
    expect(Number(org.credit_balance)).toBeCloseTo(DEFAULT_BILLING_SETTINGS.trial_credit_usd);
    expect(sb.tables.credit_ledger.map((l) => l.reason)).toEqual(['trial']);
    // En la prueba no hay factura pagada: ningún pago registrado.
    expect(sb.tables.payments).toHaveLength(0);
  });

  it('renovación pagada: registra el pago, concede créditos del mes (idempotente) y comisión al afiliado', async () => {
    const { sb, billing } = build();
    await billing.startSubscription(ctx('org1'));
    const org = sb.tables.organizations.find((o) => o.id === 'org1')!;
    const gw = billing.stripe as MockStripe;
    const meta = { organization_id: 'org1' };

    await gw.simulateRenewal(String(org.stripe_subscription_id), String(org.stripe_customer_id), 1, meta);
    expect(sb.tables.payments).toHaveLength(1);
    expect(sb.tables.payments[0]).toMatchObject({ kind: 'subscription', amount_usd: 450, currency: 'EUR', method: 'stripe' });
    expect(org.subscription_status).toBe('active');
    expect(Number(org.credit_balance)).toBeCloseTo(DEFAULT_BILLING_SETTINGS.trial_credit_usd + DEFAULT_BILLING_SETTINGS.monthly_credit_usd);
    expect(sb.tables.affiliate_commissions).toHaveLength(1);
    expect(sb.tables.affiliate_commissions[0]).toMatchObject({ affiliate_organization_id: 'aff', amount: 125, status: 'pending' });

    // El mismo evento otra vez (Stripe reintenta): nada se duplica.
    const inv = { id: sb.tables.payments[0].external_id } as { id: string };
    await billing.handleEvent({
      id: 'evt_dup',
      type: 'invoice.paid',
      data: {
        object: {
          id: inv.id,
          customer: org.stripe_customer_id,
          amount_paid: 45_000,
          currency: 'eur',
          parent: { subscription_details: { subscription: org.stripe_subscription_id, metadata: meta } },
          lines: { data: [] },
        },
      },
    } as unknown as Stripe.Event);
    expect(sb.tables.payments).toHaveLength(1);
    expect(sb.tables.affiliate_commissions).toHaveLength(1);
  });

  it('impago: marca past_due y avisa por correo; la cuenta legacy nunca se toca', async () => {
    const { sb, billing } = build();
    await billing.startSubscription(ctx('org1'));
    const org = sb.tables.organizations.find((o) => o.id === 'org1')!;
    const gw = billing.stripe as MockStripe;
    await gw.simulatePaymentFailed(String(org.stripe_subscription_id), String(org.stripe_customer_id), { organization_id: 'org1' });
    expect(org.subscription_status).toBe('past_due');
    expect(org.status).toBe('active'); // la suspensión llega tras los días de gracia (cron)
    expect(sent.some((s) => s.template === 'payment_failed' && s.to === 'ana@nueva.test')).toBe(true);

    // suspendOverdue solo actúa pasado el periodo de gracia
    expect(await billing.suspendOverdue()).toBe(0);
    org.updated_at = new Date(Date.now() - 10 * 86_400_000).toISOString();
    expect(await billing.suspendOverdue()).toBe(1);
    expect(org.status).toBe('suspended');

    const legacy = sb.tables.organizations.find((o) => o.id === 'legacy')!;
    expect(legacy.status).toBe('active');
    await expect(billing.startSubscription(ctx('legacy'))).rejects.toThrow(/no usa el cobro automático/);
  });

  it('prueba sin tarjeta: avisa al acercarse el fin y suspende al vencer sin suscripción; al suscribirse no hay segunda prueba', async () => {
    const { sb, billing } = build();
    sb.tables.organizations.push({
      id: 'trial1',
      name: 'En prueba',
      kind: 'client',
      status: 'active',
      billing_mode: 'stripe',
      billing_email: 'prueba@nueva.test',
      stripe_subscription_id: null,
      trial_ends_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      credit_balance: 10,
      updated_at: new Date().toISOString(),
    });
    const org = sb.tables.organizations.find((o) => o.id === 'trial1')!;

    // Quedan 2 días: aviso (una sola vez), sin suspender.
    expect(await billing.suspendOverdue()).toBe(0);
    expect(sent.filter((s) => s.template === 'trial_ending' && s.to === 'prueba@nueva.test')).toHaveLength(1);
    expect(await billing.suspendOverdue()).toBe(0);
    expect(sent.filter((s) => s.template === 'trial_ending')).toHaveLength(1);
    expect(org.status).toBe('active');

    // Vence: se suspende.
    org.trial_ends_at = new Date(Date.now() - 60_000).toISOString();
    expect(await billing.suspendOverdue()).toBe(1);
    expect(org.status).toBe('suspended');

    // Se suscribe: el Checkout no vuelve a dar prueba (cobra desde el primer día).
    await billing.startSubscription(ctx('trial1'));
    expect(org.subscription_status).toBe('active');
    expect(org.status).toBe('active');
  });

  it('recarga: pago único + créditos; consumo descuenta y avisa al agotarse', async () => {
    const { sb, billing, credits } = build();
    await billing.startSubscription(ctx('org1'));
    const org = sb.tables.organizations.find((o) => o.id === 'org1')!;
    await billing.topup(ctx('org1'), 50);
    expect(sb.tables.payments.some((p) => p.kind === 'topup' && p.amount_usd === 50)).toBe(true);
    const before = Number(org.credit_balance);
    expect(before).toBeCloseTo(DEFAULT_BILLING_SETTINGS.trial_credit_usd + 50);

    // Consumo de IA: coste × margen. Legacy no descuenta nada.
    await credits.consume('org1', 2, 'usage-1');
    expect(Number(org.credit_balance)).toBeCloseTo(before - 2 * DEFAULT_BILLING_SETTINGS.credit_markup);
    await credits.consume('org1', 2, 'usage-1'); // mismo id → idempotente
    expect(Number(org.credit_balance)).toBeCloseTo(before - 2 * DEFAULT_BILLING_SETTINGS.credit_markup);
    await credits.consume('legacy', 100, 'usage-2');
    expect(await credits.hasCredit('legacy')).toBe(true);

    // Agotar: el agente se pausa y se avisa una sola vez.
    await credits.consume('org1', 1000, 'usage-3');
    expect(await credits.hasCredit('org1')).toBe(false);
    await credits.consume('org1', 1, 'usage-4');
    expect(sent.filter((s) => s.template === 'credits_exhausted')).toHaveLength(1);
  });
});
