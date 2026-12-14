import { Injectable, Logger } from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';

export type PlatformSettings = {
  base_setter_prompt: string | null;
  updated_at: string | null;
};

/** Parámetros del sistema de cobro y créditos (fila única de platform_settings). */
export type BillingSettings = {
  /** Precio del plan por subcuenta (EUR/mes). */
  plan_price_eur: number;
  /** Comisión para el afiliado por subcuenta referida y mes pagado (EUR). */
  affiliate_commission_eur: number;
  /** Margen sobre el coste real de IA: saldo facturable = coste × markup. */
  credit_markup: number;
  /** Consumo de IA incluido cada mes en el plan (USD facturables). */
  monthly_credit_usd: number;
  /** Consumo incluido durante la prueba (USD facturables). */
  trial_credit_usd: number;
  /** Aviso de "créditos bajos" cuando queda este % del saldo del periodo. */
  low_credit_threshold_pct: number;
  trial_days: number;
  past_due_grace_days: number;
};

export const DEFAULT_BILLING_SETTINGS: BillingSettings = {
  plan_price_eur: 450,
  affiliate_commission_eur: 125,
  credit_markup: 1.5,
  monthly_credit_usd: 100,
  trial_credit_usd: 10,
  low_credit_threshold_pct: 20,
  trial_days: 14,
  past_due_grace_days: 7,
};

const BILLING_COLS = Object.keys(DEFAULT_BILLING_SETTINGS).join(', ');

/**
 * Ajustes globales de la plataforma (fila única en `platform_settings`).
 *
 * El principal es el "entrenamiento base" del setter: un prompt que se antepone
 * al de CADA subcuenta, de modo que todas heredan una base común (estilo, reglas
 * generales, etc.) que el super-admin controla desde el panel.
 *
 * Cacheamos el prompt base en memoria unos segundos: el setter lo lee en cada
 * respuesta y no queremos una consulta extra por mensaje.
 */
@Injectable()
export class PlatformSettingsService {
  private readonly logger = new Logger(PlatformSettingsService.name);
  private cache: { value: string | null; at: number } | null = null;
  private billingCache: { value: BillingSettings; at: number } | null = null;
  private readonly ttlMs = 30_000;

  constructor(private readonly supabase: SupabaseService) {}

  /** Prompt base a anteponer al de la subcuenta (o null). Cacheado. */
  async getBasePrompt(): Promise<string | null> {
    if (this.cache && Date.now() - this.cache.at < this.ttlMs) {
      return this.cache.value;
    }
    try {
      const { data } = await this.supabase.admin
        .from('platform_settings')
        .select('base_setter_prompt')
        .eq('id', true)
        .maybeSingle();
      const value = ((data?.base_setter_prompt as string | null) ?? null) || null;
      this.cache = { value, at: Date.now() };
      return value;
    } catch (err) {
      this.logger.warn(`No se pudo leer platform_settings: ${String(err)}`);
      return this.cache?.value ?? null;
    }
  }

  async get(): Promise<PlatformSettings> {
    const { data } = await this.supabase.admin
      .from('platform_settings')
      .select('base_setter_prompt, updated_at')
      .eq('id', true)
      .maybeSingle();
    return {
      base_setter_prompt: (data?.base_setter_prompt as string | null) ?? null,
      updated_at: (data?.updated_at as string | null) ?? null,
    };
  }

  async update(
    updatedBy: string,
    patch: { base_setter_prompt?: string | null },
  ): Promise<PlatformSettings> {
    const row: Record<string, unknown> = {
      id: true,
      updated_at: new Date().toISOString(),
      updated_by: updatedBy,
    };
    if (patch.base_setter_prompt !== undefined) {
      row.base_setter_prompt = patch.base_setter_prompt?.trim() || null;
    }
    const { data, error } = await this.supabase.admin
      .from('platform_settings')
      .upsert(row, { onConflict: 'id' })
      .select('base_setter_prompt, updated_at')
      .single();
    if (error) throw error;
    this.cache = null; // invalida caché
    return {
      base_setter_prompt: (data.base_setter_prompt as string | null) ?? null,
      updated_at: (data.updated_at as string | null) ?? null,
    };
  }

  /** Parámetros de cobro/créditos. Cacheado (se lee en cada llamada a la IA). */
  async getBilling(): Promise<BillingSettings> {
    if (this.billingCache && Date.now() - this.billingCache.at < this.ttlMs) {
      return this.billingCache.value;
    }
    try {
      const { data } = await this.supabase.admin
        .from('platform_settings')
        .select(BILLING_COLS)
        .eq('id', true)
        .maybeSingle();
      const row = (data ?? {}) as Record<string, unknown>;
      const value = { ...DEFAULT_BILLING_SETTINGS };
      for (const key of Object.keys(DEFAULT_BILLING_SETTINGS) as (keyof BillingSettings)[]) {
        const v = Number(row[key]);
        if (Number.isFinite(v) && row[key] != null) value[key] = v;
      }
      this.billingCache = { value, at: Date.now() };
      return value;
    } catch (err) {
      this.logger.warn(`No se pudieron leer los ajustes de cobro: ${String(err)}`);
      return this.billingCache?.value ?? DEFAULT_BILLING_SETTINGS;
    }
  }

  async updateBilling(updatedBy: string, patch: Partial<BillingSettings>): Promise<BillingSettings> {
    const row: Record<string, unknown> = { id: true, updated_at: new Date().toISOString(), updated_by: updatedBy };
    for (const key of Object.keys(DEFAULT_BILLING_SETTINGS) as (keyof BillingSettings)[]) {
      if (patch[key] !== undefined) row[key] = patch[key];
    }
    const { error } = await this.supabase.admin.from('platform_settings').upsert(row, { onConflict: 'id' });
    if (error) throw error;
    this.billingCache = null;
    return this.getBilling();
  }
}
