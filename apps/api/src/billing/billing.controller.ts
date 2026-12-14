import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsNumber, Max, Min } from 'class-validator';
import { AuthGuard } from '../auth/auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthContext } from '../auth/auth.types';
import { BillingService } from './billing.service';
import { CreditsService } from './credits.service';
import { AffiliateService } from './affiliate.service';

class TopupDto {
  @Type(() => Number) @IsNumber() @Min(10) @Max(5000) amount_eur!: number;
}

/** Facturación de la organización activa (visible para admins de la org). */
@Controller('billing')
@UseGuards(AuthGuard)
export class BillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly credits: CreditsService,
    private readonly affiliates: AffiliateService,
  ) {}

  @Get('status')
  status(@CurrentUser() user: AuthContext) {
    return this.billing.status(user.organizationId);
  }

  @Get('ledger')
  ledger(@CurrentUser() user: AuthContext) {
    return this.credits.ledger(user.organizationId);
  }

  /** Panel de afiliados: código, enlace, referidos y comisiones de la organización activa. */
  @Get('affiliate')
  affiliate(@CurrentUser() user: AuthContext) {
    return this.affiliates.summary(user);
  }

  @Post('checkout')
  checkout(@CurrentUser() user: AuthContext) {
    return this.billing.startSubscription(user);
  }

  @Post('portal')
  portal(@CurrentUser() user: AuthContext) {
    return this.billing.portal(user);
  }

  @Post('topup')
  topup(@CurrentUser() user: AuthContext, @Body() dto: TopupDto) {
    return this.billing.topup(user, dto.amount_eur);
  }
}
