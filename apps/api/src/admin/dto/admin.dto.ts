import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateOrgDto {
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  /** Opcional: se genera a partir del nombre. */
  @IsOptional() @IsString() @MinLength(2) @MaxLength(60) slug?: string;
  /** Heredado (panel antiguo). Ignorado si se indica `plan_type`. */
  @IsOptional() @IsString() @MaxLength(40) plan?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10000) seats?: number;
  /** Alta completa (acordado 14-dic): tipo de cuenta + tipo de plan + correo del administrador. */
  @IsOptional() @IsIn(['client', 'agency']) kind?: 'client' | 'agency';
  @IsOptional() @IsIn(['free', 'trial', 'paid']) plan_type?: 'free' | 'trial' | 'paid';
  @IsOptional() @IsEmail() @MaxLength(160) admin_email?: string;
  @IsOptional() @IsString() @MaxLength(120) admin_name?: string;
  /** Afiliado/agencia a la que se le atribuye la cuenta (cobra comisión). */
  @IsOptional() @IsUUID() referred_by_organization_id?: string;
  /** Agencia a la que pertenece como subcuenta (sus admins podrán entrar). */
  @IsOptional() @IsUUID() parent_organization_id?: string;
}

export class UpdateCommissionDto {
  @IsIn(['pending', 'paid', 'canceled']) status!: 'pending' | 'paid' | 'canceled';
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}

export class UpdateOrgDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(40) plan?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(10000) seats?: number;
  @IsOptional() @IsIn(['active', 'suspended']) status?: 'active' | 'suspended';
}

export class SuspendOrgDto {
  @IsBoolean() suspended!: boolean;
}

export class CreateUserDto {
  @IsEmail() @MaxLength(160) email!: string;
  /** Opcional: sin contraseña, el usuario recibe un correo para crearla. */
  @IsOptional() @IsString() @MinLength(8) @MaxLength(72) password?: string;
  @IsOptional() @IsString() @MaxLength(120) fullName?: string;
  @IsUUID() organizationId!: string;
  @IsOptional() @IsIn(['admin', 'closer']) role?: 'admin' | 'closer';
}

export class RoleDto {
  @IsUUID() organizationId!: string;
  @IsIn(['admin', 'closer']) role!: 'admin' | 'closer';
}

export class MembershipDto {
  @IsUUID() organizationId!: string;
  @IsOptional() @IsIn(['admin', 'closer']) role?: 'admin' | 'closer';
}

export class MoveUserDto {
  @IsOptional() @IsUUID() fromOrganizationId?: string;
  @IsUUID() toOrganizationId!: string;
  @IsOptional() @IsIn(['admin', 'closer']) role?: 'admin' | 'closer';
}

export class ResetPasswordDto {
  @IsString() @MinLength(8) @MaxLength(72) password!: string;
}

export class BanDto {
  @IsBoolean() banned!: boolean;
}

export class PlatformAdminDto {
  @IsBoolean() value!: boolean;
}

export class UpdatePlatformSettingsDto {
  @IsOptional() @IsString() @MaxLength(20000) base_setter_prompt?: string;
}

export class UpdateBillingDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(1000000)
  monthly_price_usd?: number;
  @IsOptional() @IsIn(['trial', 'active', 'past_due', 'canceled'])
  subscription_status?: 'trial' | 'active' | 'past_due' | 'canceled';
  @IsOptional() @IsString() @MaxLength(40) next_charge_at?: string;
}

export class RecordPaymentDto {
  @Type(() => Number) @IsNumber() @Min(0) @Max(1000000) amount_usd!: number;
  @IsOptional() @IsString() @MaxLength(8) currency?: string;
  @IsOptional() @IsIn(['paid', 'pending', 'failed', 'refunded'])
  status?: 'paid' | 'pending' | 'failed' | 'refunded';
  @IsOptional() @IsString() @MaxLength(40) period_start?: string;
  @IsOptional() @IsString() @MaxLength(40) period_end?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

/** Modo de facturación y jerarquía de una organización (solo super-admin). */
export class UpdateOrgBillingModeDto {
  @IsOptional() @IsIn(['legacy', 'stripe', 'agency_child'])
  billing_mode?: 'legacy' | 'stripe' | 'agency_child';
  @IsOptional() @IsIn(['client', 'agency']) kind?: 'client' | 'agency';
  /** uuid o null para desvincular de la agencia. */
  @IsOptional() parent_organization_id?: string | null;
  @IsOptional() @IsEmail() billing_email?: string;
  @IsOptional() @IsString() @MaxLength(40) affiliate_code?: string | null;
  @IsOptional() referred_by_organization_id?: string | null;
}

export class AdjustCreditsDto {
  /** Positivo añade saldo, negativo lo quita (en unidades de saldo, no en créditos ×100). */
  @Type(() => Number) @IsNumber() @Min(-100000) @Max(100000) delta!: number;
  @IsString() @MaxLength(300) note!: string;
}

export class UpdateBillingSettingsDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) plan_price_eur?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) affiliate_commission_eur?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) @Max(10) credit_markup?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) monthly_credit_usd?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) trial_credit_usd?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(90) low_credit_threshold_pct?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(90) trial_days?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(60) past_due_grace_days?: number;
}

export class SimulateStripeDto {
  @IsUUID() organization_id!: string;
  @IsIn(['renewal', 'payment_failed']) event!: 'renewal' | 'payment_failed';
}

export class CreateInvitationDto {
  @IsOptional() @IsEmail() email?: string;
  @IsIn(['client', 'agency']) kind!: 'client' | 'agency';
  @IsOptional() @IsString() @MaxLength(80) organization_name?: string;
  @IsOptional() @IsString() @MaxLength(40) affiliate_code?: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(90) expires_days?: number;
  @IsOptional() @IsBoolean() send_email?: boolean;
}
