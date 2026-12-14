import { Controller, Headers, HttpCode, Post, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { BillingService } from './billing.service';

/**
 * Webhook de Stripe. Va bajo /api/webhooks para que main.ts conserve el cuerpo
 * crudo (`rawBody`), imprescindible para verificar la firma.
 * En el panel de Stripe: Developers → Webhooks → endpoint
 *   https://<api>/api/webhooks/stripe
 * con los eventos checkout.session.completed, customer.subscription.*,
 * invoice.paid e invoice.payment_failed.
 */
@Controller('webhooks/stripe')
export class StripeWebhookController {
  constructor(private readonly billing: BillingService) {}

  @Post()
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 600 } })
  async handle(@Req() req: Request, @Headers('stripe-signature') signature?: string) {
    const raw = (req as Request & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    return this.billing.handleWebhook(raw, signature);
  }
}
