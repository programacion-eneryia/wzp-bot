-- =============================================================================
-- Migración 0037 — Modo agencia, pagos automáticos (Stripe), créditos,
--                  invitaciones, afiliados y correos
--
-- ¡IMPORTANTE! Las organizaciones que YA existen quedan en `billing_mode =
-- 'legacy'`: ningún cobro, trial, bloqueo por créditos ni suspensión automática
-- les afecta. Solo las organizaciones creadas a partir de ahora (por invitación
-- o por una agencia) entran en el sistema nuevo. Migrar una cuenta legacy al
-- nuevo sistema es una acción manual del super-admin.
--
-- Qué añade:
--   1. organizations: tipo (cliente/agencia), agencia padre, modo de
--      facturación, trial, monedero de créditos, afiliados.
--   2. credit_ledger: movimientos del monedero (concesión mensual, consumo,
--      recarga, ajuste). Idempotente por referencia.
--   3. invitations: enlaces de registro (solo se entra por invitación).
--   4. affiliate_commissions: comisiones generadas por organizaciones referidas.
--   5. email_logs: correos transaccionales enviados.
--   6. payments.kind: suscripción | recarga | manual.
--   7. platform_settings: precios, margen de créditos y umbrales.
-- =============================================================================

-- 1) organizations ------------------------------------------------------------
alter table public.organizations
  add column if not exists kind text not null default 'client'
    check (kind in ('client', 'agency')),
  add column if not exists parent_organization_id uuid
    references public.organizations (id) on delete set null,
  -- Por defecto 'legacy' (sin cobro automático): solo los flujos nuevos
  -- (registro por invitación, subcuentas de agencia) fijan 'stripe'/'agency_child'.
  add column if not exists billing_mode text not null default 'legacy'
    check (billing_mode in ('legacy', 'stripe', 'agency_child')),
  add column if not exists billing_email text,
  add column if not exists trial_ends_at timestamptz,
  add column if not exists stripe_subscription_item_id text,
  -- Monedero: saldo en USD "facturable" (coste real de IA × margen). En la
  -- interfaz 1 crédito = 0,01 $ facturable.
  add column if not exists credit_balance numeric(14, 4) not null default 0,
  add column if not exists monthly_credit_grant numeric(12, 2) not null default 0,
  add column if not exists credits_renewed_at timestamptz,
  add column if not exists credits_low_notified_at timestamptz,
  add column if not exists credits_exhausted_notified_at timestamptz,
  -- Afiliados (internos): código propio y quién la trajo.
  add column if not exists affiliate_code text,
  add column if not exists referred_by_organization_id uuid
    references public.organizations (id) on delete set null;

create unique index if not exists organizations_affiliate_code_idx
  on public.organizations (lower(affiliate_code)) where affiliate_code is not null;
create index if not exists organizations_parent_idx
  on public.organizations (parent_organization_id) where parent_organization_id is not null;

-- Las cuentas que ya existen NO entran en el cobro automático (explícito por claridad).
update public.organizations set billing_mode = 'legacy' where billing_mode is distinct from 'legacy';

-- 2) credit_ledger -------------------------------------------------------------
create table if not exists public.credit_ledger (
  id               uuid primary key default gen_random_uuid(),
  organization_id  uuid not null references public.organizations (id) on delete cascade,
  -- Positivo = entra saldo; negativo = consumo. En USD facturable.
  delta            numeric(14, 6) not null,
  balance_after    numeric(14, 4) not null,
  reason           text not null check (reason in ('grant', 'trial', 'usage', 'topup', 'adjustment')),
  -- Referencia para idempotencia (p.ej. 'ai_usage' + id de la llamada, 'payment' + id).
  ref_type         text,
  ref_id           text,
  note             text,
  created_by       uuid references auth.users (id) on delete set null,
  created_at       timestamptz not null default now()
);

create index if not exists credit_ledger_org_idx
  on public.credit_ledger (organization_id, created_at desc);
create unique index if not exists credit_ledger_ref_idx
  on public.credit_ledger (organization_id, reason, ref_type, ref_id) where ref_id is not null;

alter table public.credit_ledger enable row level security;

drop policy if exists "credit_ledger_select_member" on public.credit_ledger;
create policy "credit_ledger_select_member"
  on public.credit_ledger for select
  using (organization_id in (select public.user_org_ids()));

-- 3) invitations ----------------------------------------------------------------
create table if not exists public.invitations (
  id                        uuid primary key default gen_random_uuid(),
  token                     text not null unique,
  -- Si se fija, solo ese correo puede usarla.
  email                     text,
  kind                      text not null default 'client' check (kind in ('client', 'agency')),
  organization_name         text,
  -- Agencia que invita (sus subcuentas se crean como agency_child).
  inviter_organization_id   uuid references public.organizations (id) on delete set null,
  affiliate_code            text,
  note                      text,
  created_by                uuid references auth.users (id) on delete set null,
  expires_at                timestamptz not null default (now() + interval '14 days'),
  used_at                   timestamptz,
  used_by_organization_id   uuid references public.organizations (id) on delete set null,
  created_at                timestamptz not null default now()
);

create index if not exists invitations_inviter_idx on public.invitations (inviter_organization_id);
alter table public.invitations enable row level security;

-- 4) affiliate_commissions --------------------------------------------------------
create table if not exists public.affiliate_commissions (
  id                         uuid primary key default gen_random_uuid(),
  affiliate_organization_id  uuid not null references public.organizations (id) on delete cascade,
  referred_organization_id   uuid not null references public.organizations (id) on delete cascade,
  payment_id                 uuid references public.payments (id) on delete set null,
  amount                     numeric(10, 2) not null,
  currency                   text not null default 'EUR',
  status                     text not null default 'pending' check (status in ('pending', 'paid', 'void')),
  period_start               date,
  period_end                 date,
  note                       text,
  created_at                 timestamptz not null default now(),
  paid_at                    timestamptz
);

create index if not exists affiliate_commissions_affiliate_idx
  on public.affiliate_commissions (affiliate_organization_id, created_at desc);
create unique index if not exists affiliate_commissions_payment_idx
  on public.affiliate_commissions (payment_id) where payment_id is not null;

alter table public.affiliate_commissions enable row level security;

drop policy if exists "affiliate_commissions_select_member" on public.affiliate_commissions;
create policy "affiliate_commissions_select_member"
  on public.affiliate_commissions for select
  using (affiliate_organization_id in (select public.user_org_ids()));

-- 5) email_logs ----------------------------------------------------------------------
create table if not exists public.email_logs (
  id               uuid primary key default gen_random_uuid(),
  organization_id  uuid references public.organizations (id) on delete set null,
  to_email         text not null,
  template         text not null,
  subject          text not null,
  status           text not null default 'sent' check (status in ('sent', 'failed', 'mocked')),
  provider_id      text,
  error            text,
  created_at       timestamptz not null default now()
);

create index if not exists email_logs_created_idx on public.email_logs (created_at desc);
alter table public.email_logs enable row level security;

-- 6) payments ----------------------------------------------------------------------
alter table public.payments
  add column if not exists kind text not null default 'manual'
    check (kind in ('subscription', 'topup', 'manual')),
  add column if not exists stripe_invoice_id text,
  add column if not exists invoice_url text;

-- 7) platform_settings: precios y parámetros del sistema de créditos ---------------
alter table public.platform_settings
  -- Precio del plan por subcuenta y comisión de afiliado (EUR).
  add column if not exists plan_price_eur            numeric(10, 2) not null default 450,
  add column if not exists affiliate_commission_eur  numeric(10, 2) not null default 125,
  -- Créditos: margen sobre el coste real de IA y consumo incluido al mes (USD).
  add column if not exists credit_markup             numeric(6, 3) not null default 1.5,
  add column if not exists monthly_credit_usd        numeric(10, 2) not null default 100,
  add column if not exists trial_credit_usd          numeric(10, 2) not null default 10,
  add column if not exists low_credit_threshold_pct  integer not null default 20,
  add column if not exists trial_days                integer not null default 14,
  -- Días de gracia tras un pago fallido antes de suspender.
  add column if not exists past_due_grace_days       integer not null default 7;

-- Helper: ids de las organizaciones a las que el usuario accede, incluyendo las
-- subcuentas de las agencias donde es admin (para RLS y el selector de org).
create or replace function public.user_org_ids()
returns setof uuid
language sql
security definer
stable
set search_path = public
as $$
  select m.organization_id
  from public.memberships m
  where m.user_id = auth.uid()
  union
  select o.id
  from public.organizations o
  join public.memberships m
    on m.organization_id = o.parent_organization_id
   and m.user_id = auth.uid()
   and m.role = 'admin';
$$;

-- ¿Admin de esta organización? También si es admin de su agencia padre.
create or replace function public.is_org_admin(org uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (
    select 1
    from public.memberships m
    where m.user_id = auth.uid()
      and m.role = 'admin'
      and (
        m.organization_id = org
        or m.organization_id = (select o.parent_organization_id from public.organizations o where o.id = org)
      )
  );
$$;

-- 8) credit_apply: movimiento atómico del monedero ------------------------------------
-- Actualiza el saldo y deja el apunte en credit_ledger en una sola transacción.
-- Idempotente: si ya existe un apunte con la misma (org, reason, ref_type, ref_id)
-- no hace nada y devuelve el saldo actual. Solo la usa el backend (service role).
create or replace function public.credit_apply(
  p_org        uuid,
  p_delta      numeric,
  p_reason     text,
  p_ref_type   text default null,
  p_ref_id     text default null,
  p_note       text default null,
  p_created_by uuid default null
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_balance numeric;
begin
  if p_ref_id is not null and exists (
    select 1 from public.credit_ledger
    where organization_id = p_org
      and reason = p_reason
      and ref_type is not distinct from p_ref_type
      and ref_id = p_ref_id
  ) then
    select credit_balance into v_balance from public.organizations where id = p_org;
    return v_balance;
  end if;

  update public.organizations
     set credit_balance = credit_balance + p_delta
   where id = p_org
  returning credit_balance into v_balance;

  if v_balance is null then
    raise exception 'organization % not found', p_org;
  end if;

  insert into public.credit_ledger
    (organization_id, delta, balance_after, reason, ref_type, ref_id, note, created_by)
  values
    (p_org, p_delta, v_balance, p_reason, p_ref_type, p_ref_id, p_note, p_created_by);

  return v_balance;
end;
$$;

revoke all on function public.credit_apply(uuid, numeric, text, text, text, text, uuid) from public, anon, authenticated;
