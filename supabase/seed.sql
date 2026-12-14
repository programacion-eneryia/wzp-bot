-- =============================================================================
-- Datos de DEMO para los entornos LOCAL y de PRUEBAS (supabase db reset).
-- NUNCA se ejecuta en producción. Crea:
--   * admin@local.test    → super-admin de plataforma (contraseña: admin1234)
--   * agencia@local.test  → admin de una AGENCIA activa y pagando (código de afiliado AGENCIADEMO)
--   * prueba@local.test   → admin de "Dental Norte", subcuenta de la agencia en PERIODO DE PRUEBA
--   * cliente@local.test  → admin de un CLIENTE directo de pago (pendiente de activar), referido por PEPE
--   * legacy@local.test   → admin de una cuenta LEGACY (como las actuales)
--   * afiliado@local.test → "Afiliado Demo" con código PEPE para probar comisiones
-- Contraseña de todos los demás: demo1234
-- =============================================================================

create extension if not exists pgcrypto;

create or replace function pg_temp.seed_user(p_email text, p_password text, p_name text)
returns uuid language plpgsql as $$
declare v_id uuid := gen_random_uuid();
begin
  insert into auth.users (
    id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
    -- GoTrue no tolera NULL en estas columnas de texto (falla el login con 500)
    confirmation_token, recovery_token, email_change, email_change_token_new, email_change_token_current,
    phone_change, phone_change_token, reauthentication_token
  ) values (
    v_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', p_email,
    crypt(p_password, gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}'::jsonb, jsonb_build_object('full_name', p_name), now(), now(),
    '', '', '', '', '', '', '', ''
  );
  insert into auth.identities (id, user_id, provider_id, provider, identity_data, last_sign_in_at, created_at, updated_at)
  values (gen_random_uuid(), v_id, v_id::text, 'email', jsonb_build_object('sub', v_id::text, 'email', p_email), now(), now(), now());
  insert into public.profiles (id, email, full_name) values (v_id, p_email, p_name)
    on conflict (id) do update set email = excluded.email, full_name = excluded.full_name;
  return v_id;
end $$;

do $$
declare
  v_admin   uuid := pg_temp.seed_user('admin@local.test',   'admin1234', 'Admin Plataforma');
  v_agency  uuid := pg_temp.seed_user('agencia@local.test', 'demo1234',  'Ana Agencia');
  v_client  uuid := pg_temp.seed_user('cliente@local.test', 'demo1234',  'Carlos Cliente');
  v_legacy  uuid := pg_temp.seed_user('legacy@local.test',  'demo1234',  'Lucía Legacy');
  v_aff     uuid := pg_temp.seed_user('afiliado@local.test','demo1234',  'Pepe Afiliado');
  v_trial   uuid := pg_temp.seed_user('prueba@local.test',  'demo1234',  'Paula Prueba');
  o_agency  uuid; o_client uuid; o_legacy uuid; o_aff uuid; o_trial uuid;
begin
  update public.profiles set is_platform_admin = true where id = v_admin;

  -- Agencia: cuenta de administración de pago, ya activa (suscripción simulada). Código de afiliado propio.
  insert into public.organizations (name, slug, plan, kind, billing_mode, billing_email, status, onboarding_completed_at, affiliate_code, trial_ends_at,
                                    stripe_customer_id, stripe_subscription_id, subscription_status, next_charge_at, credit_balance, monthly_credit_grant)
  values ('Agencia Demo', 'agencia-demo', 'setter', 'agency', 'stripe', 'agencia@local.test', 'active', now(), 'AGENCIADEMO', now() - interval '20 days',
          'cus_demo_agencia', 'sub_demo_agencia', 'active', now() + interval '10 days', 100, 100)
  returning id into o_agency;
  insert into public.credit_ledger (organization_id, delta, balance_after, reason, ref_type, ref_id, note)
  values (o_agency, 100, 100, 'grant', 'organization', o_agency::text, 'Créditos del mes');
  insert into public.payments (organization_id, amount_usd, currency, method, status, kind, external_id, stripe_invoice_id, note, period_start, period_end, created_at)
  values (o_agency, 450, 'EUR', 'stripe', 'paid', 'subscription', 'in_demo_agencia_1', 'in_demo_agencia_1', 'Plan Setter · Agencia Demo',
          (now() - interval '20 days')::date, (now() + interval '10 days')::date, now() - interval '20 days');

  insert into public.organizations (name, slug, plan, kind, billing_mode, billing_email, status, onboarding_completed_at, referred_by_organization_id)
  values ('Afiliado Demo', 'afiliado-demo', 'setter', 'client', 'legacy', 'afiliado@local.test', 'active', now(), null)
  returning id into o_aff;
  update public.organizations set affiliate_code = 'PEPE' where id = o_aff;

  -- Cliente directo de pago (pendiente de activar), traído por el afiliado.
  insert into public.organizations (name, slug, plan, kind, billing_mode, billing_email, status, onboarding_completed_at, referred_by_organization_id, trial_ends_at)
  values ('Clínica Sol', 'clinica-sol', 'setter', 'client', 'stripe', 'cliente@local.test', 'suspended', now(), o_aff, now())
  returning id into o_client;

  -- Subcuenta de la agencia en periodo de prueba (sin tarjeta, 14 días, 1.000 créditos).
  insert into public.organizations (name, slug, plan, kind, billing_mode, billing_email, status, onboarding_completed_at, parent_organization_id, referred_by_organization_id, trial_ends_at, credit_balance, monthly_credit_grant)
  values ('Dental Norte', 'dental-norte', 'setter', 'client', 'stripe', 'prueba@local.test', 'active', now(), o_agency, o_agency, now() + interval '14 days', 10, 10)
  returning id into o_trial;
  insert into public.credit_ledger (organization_id, delta, balance_after, reason, ref_type, ref_id, note)
  values (o_trial, 10, 10, 'trial', 'organization', o_trial::text, 'Créditos de prueba');

  insert into public.organizations (name, slug, plan, kind, billing_mode, status, onboarding_completed_at)
  values ('Cuenta Legacy', 'cuenta-legacy', 'pro', 'client', 'legacy', 'active', now())
  returning id into o_legacy;

  insert into public.memberships (user_id, organization_id, role) values
    (v_agency, o_agency, 'admin'),
    (v_client, o_client, 'admin'),
    (v_legacy, o_legacy, 'admin'),
    (v_aff,    o_aff,    'admin'),
    (v_trial,  o_trial,  'admin');

  -- Consumo de IA de ejemplo para la cuenta legacy (gráficas de costes del panel).
  insert into public.ai_usage (organization_id, model, purpose, prompt_tokens, completion_tokens, total_tokens, cost_usd, created_at)
  select o_legacy, 'anthropic/claude-sonnet-4.6', 'respond', 1200, 300, 1500, 0.012, now() - (g || ' hours')::interval
  from generate_series(1, 48) g;
end $$;
