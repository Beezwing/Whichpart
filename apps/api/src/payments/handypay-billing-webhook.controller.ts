import {
  Controller,
  Headers,
  HttpCode,
  Logger,
  Post,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { HandyPayService } from './handypay.service';
import { PlatformBillingService } from './platform-billing.service';

/**
 * Public -- HandyPay calls this for the marketplace's OWN account (supplier
 * statement payments). Same rule as the per-supplier webhook: a verified
 * body only names a session, and the outcome is re-fetched from HandyPay.
 */
@Controller('webhooks/handypay-billing')
export class HandyPayBillingWebhookController {
  private readonly logger = new Logger(HandyPayBillingWebhookController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly handyPay: HandyPayService,
    private readonly billing: PlatformBillingService,
  ) {}

  @Post()
  @HttpCode(200)
  async handle(
    @Headers('x-handypay-signature') signature: string | undefined,
    @Req() req: RawBodyRequest<Request>,
  ) {
    const secret = this.billing.webhookSecret;
    if (!secret) return { received: false };
    const event = this.handyPay.verifyWebhook(req.rawBody, signature, secret);
    if (!event) {
      this.logger.warn('HandyPay billing webhook failed verification');
      return { received: false };
    }
    const sessionId = HandyPayService.webhookSessionId(event);
    this.logger.log(
      `HandyPay billing webhook verified: type=${String(event.type)} session=${sessionId ?? 'none'}`,
    );
    // Subscription checkouts, renewals and failures: re-read HandyPay's own
    // subscription list rather than trust anything in the event body.
    const type = String(event.type);
    if (/^(customer.subscription.|invoice.|checkout.session.)/.test(type)) {
      const sync = () =>
        this.billing
          .syncSubscriptions()
          .catch((err: unknown) =>
            this.logger.warn(`Subscription sync failed: ${String(err)}`),
          );
      await sync();
      // A just-finished subscription checkout can take a few seconds to
      // appear in HandyPay's list.
      if (type === 'checkout.session.completed' && !sessionId) {
        await new Promise((r) => setTimeout(r, 5000));
        await sync();
      }
    }
    if (!sessionId) return { received: true };
    const invoice = await this.prisma.supplierInvoice.findFirst({
      where: { providerReference: sessionId },
      select: { id: true },
    });
    if (!invoice) return { received: true };
    // Same short re-check as the sale webhook: the event can beat HandyPay's
    // own lookup by a moment.
    for (let i = 0; i < 4; i++) {
      if (await this.billing.settleIfPaid(invoice.id)) break;
      if (i < 3) await new Promise((r) => setTimeout(r, 2000));
    }
    return { received: true };
  }
}
