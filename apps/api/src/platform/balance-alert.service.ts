import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OpenRouterService } from '../openrouter/openrouter.service';
import { SupabaseService } from '../supabase/supabase.service';
import { EmailService } from '../email/email.service';
import { ErrorLogService } from './error-log.service';

export type ProviderBalance = {
  total: number;
  used: number;
  remaining: number;
  /** Media de gasto diario de los últimos 7 días (ai_usage.cost_usd). */
  dailyBurnUsd: number;
  /** Días estimados de saldo al ritmo actual (null si no hay consumo). */
  daysLeft: number | null;
  low: boolean;
  checkedAt: string;
};

/**
 * Vigila el saldo del proveedor de IA (OpenRouter). Cuando el saldo se agota
 * el setter deja de responder a TODOS los clientes (error 402), así que
 * avisamos con margen: entrada en `error_logs` (panel → Errores) y correo a
 * los administradores de plataforma, como mucho una vez al día.
 *
 *   OPENROUTER_LOW_BALANCE_USD   umbral en USD (por defecto 50)
 *   OPENROUTER_LOW_BALANCE_DAYS  o días de margen al ritmo actual (por defecto 5)
 */
@Injectable()
export class BalanceAlertService {
  private readonly logger = new Logger(BalanceAlertService.name);
  private last: ProviderBalance | null = null;
  private lastNotifiedAt = 0;

  constructor(
    private readonly config: ConfigService,
    private readonly openrouter: OpenRouterService,
    private readonly supabase: SupabaseService,
    private readonly email: EmailService,
    private readonly errors: ErrorLogService,
  ) {}

  /** Último valor comprobado (para mostrarlo en el panel sin llamar al proveedor). */
  get latest(): ProviderBalance | null {
    return this.last;
  }

  async check(): Promise<ProviderBalance> {
    const { total, used, remaining } = await this.openrouter.credits();
    const dailyBurnUsd = await this.dailyBurn();
    const daysLeft = dailyBurnUsd > 0 ? Math.floor(remaining / dailyBurnUsd) : null;
    const minUsd = Number(this.config.get('OPENROUTER_LOW_BALANCE_USD') ?? 50);
    const minDays = Number(this.config.get('OPENROUTER_LOW_BALANCE_DAYS') ?? 5);
    const low = remaining < minUsd || (daysLeft !== null && daysLeft < minDays);
    const balance: ProviderBalance = {
      total,
      used,
      remaining,
      dailyBurnUsd,
      daysLeft,
      low,
      checkedAt: new Date().toISOString(),
    };
    this.last = balance;

    if (low && Date.now() - this.lastNotifiedAt > 24 * 3600_000) {
      this.lastNotifiedAt = Date.now();
      const msg = `Saldo del proveedor de IA bajo: quedan ${remaining.toFixed(2)} $ (gasto ≈ ${dailyBurnUsd.toFixed(2)} $/día${daysLeft !== null ? `, ~${daysLeft} días` : ''}). Si se agota, el agente deja de responder en TODAS las cuentas.`;
      this.logger.warn(msg);
      await this.errors.log({ level: 'warn', source: 'balance', message: msg, detail: { ...balance } });
      await this.notifyPlatformAdmins(msg);
    }
    return balance;
  }

  private async dailyBurn(): Promise<number> {
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const { data } = await this.supabase.admin.from('ai_usage').select('cost_usd').gte('created_at', since);
    const sum = (data ?? []).reduce((acc, r) => acc + Number(r.cost_usd ?? 0), 0);
    return sum / 7;
  }

  private async notifyPlatformAdmins(message: string) {
    const { data } = await this.supabase.admin.from('profiles').select('email').eq('is_platform_admin', true);
    const emails = (data ?? []).map((r) => r.email).filter((e): e is string => Boolean(e));
    for (const to of emails) {
      await this.email.send({
        to,
        template: 'provider_balance_low',
        content: {
          subject: 'Aviso: saldo del proveedor de IA bajo',
          html: `<p>${message}</p><p>Recarga el saldo en el panel del proveedor para que el servicio no se interrumpa.</p>`,
        },
      });
    }
  }
}
