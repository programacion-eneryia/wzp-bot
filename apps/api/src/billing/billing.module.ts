import { Global, Module } from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { AdminModule } from '../admin/admin.module';
import { AgencyController } from './agency.controller';
import { AgencyService } from './agency.service';
import { InvitationsService } from './invitations.service';
import { PublicRegisterController } from './public-register.controller';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { CreditsService } from './credits.service';
import { StripeWebhookController } from './stripe-webhook.controller';
import { ProvisioningService } from './provisioning.service';
import { AffiliateService } from './affiliate.service';

/**
 * Cobro (Stripe) y créditos. Global porque `CreditsService` lo consulta el
 * registro de consumo de IA y la mensajería, y `BillingService` el cron y el
 * panel de agencia.
 */
@Global()
@Module({
  imports: [AdminModule],
  controllers: [BillingController, StripeWebhookController, AgencyController, PublicRegisterController],
  providers: [BillingService, CreditsService, AgencyService, InvitationsService, ProvisioningService, AffiliateService, AuthGuard],
  exports: [BillingService, CreditsService, AgencyService, InvitationsService, ProvisioningService, AffiliateService],
})
export class BillingModule {}
