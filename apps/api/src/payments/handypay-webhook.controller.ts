import {
  Controller,
  Headers,
  HttpCode,
  Logger,
  Param,
  Post,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { CryptoService } from '../common/crypto.service';
import { CommissionService } from '../common/commission.service';
import { HandyPayService } from './handypay.service';

/**
 * Public -- HandyPay's servers call this. Each supplier registers
 * /api/webhooks/handypay/<their supplier id> in THEIR OWN HandyPay
 * dashboard, so the path tells us whose signing secret to verify with
 * (the marketplace never shares one secret across suppliers). A request
 * that doesn't verify against that supplier's secret is rejected; one that
 * does only names a session, and the real outcome is then fetched with the
 * supplier's API key -- the webhook body never decides "paid" by itself.
 */
@Controller('webhooks/handypay')
export class HandyPayWebhookController {
  private readonly logger = new Logger(HandyPayWebhookController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly handyPay: HandyPayService,
    private readonly commission: CommissionService,
  ) {}

  @Post(':supplierId')
  @HttpCode(200)
  async handle(
    @Param('supplierId') supplierId: string,
    @Headers('x-handypay-signature') signature: string | undefined,
    @Req() req: RawBodyRequest<Request>,
  ) {
    const account = await this.prisma.supplierPaymentAccount.findFirst({
      where: { supplierId, provider: 'HANDYPAY' },
    });
    if (!account?.encryptedApiKey || !account.encryptedApiSecret) {
      // Indistinguishable from a bad signature on purpose.
      return { received: false };
    }

    const event = this.handyPay.verifyWebhook(
      req.rawBody,
      signature,
      this.crypto.decrypt(account.encryptedApiSecret),
    );
    if (!event) {
      this.logger.warn(
        `HandyPay webhook for ${supplierId} failed verification`,
      );
      return { received: false };
    }

    const sessionId = HandyPayService.webhookSessionId(event);
    this.logger.log(
      `HandyPay webhook verified for ${supplierId}: type=${String(event.type)} session=${sessionId ?? 'none'}`,
    );
    if (!sessionId) return { received: true };

    const payment = await this.prisma.payment.findFirst({
      where: {
        provider: 'HANDYPAY',
        providerReference: sessionId,
        order: { supplierId },
      },
      include: { order: true },
    });
    if (!payment) {
      this.logger.warn(
        `HandyPay webhook for unknown session ${sessionId} (supplier ${supplierId})`,
      );
      return { received: true };
    }

    // The event can reach us a moment before HandyPay's own lookup shows the
    // session as paid, so look a few times (HandyPay wants a reply within
    // ~10s) before settling for "not paid yet" -- the order page also
    // re-checks when the customer returns.
    const apiKey = this.crypto.decrypt(account.encryptedApiKey);
    let status = await this.handyPay.getSession(apiKey, sessionId);
    for (let i = 0; i < 3 && status && !status.paid && !status.failed; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      status = await this.handyPay.getSession(apiKey, sessionId);
    }
    this.logger.log(
      `HandyPay session ${sessionId}: paid=${String(status?.paid)} failed=${String(status?.failed)} amount=${String(status?.amountMinor)} ${String(status?.currency)}; order ${payment.order.orderNumber} is ${payment.order.status}`,
    );
    if (!status) return { received: true };

    const order = payment.order;
    if (status.paid && order.status === 'AWAITING_PAYMENT') {
      // Never mark an order paid for a different amount than it was
      // created for -- that would be a session someone tampered with.
      const expected = Math.round(Number(order.total) * 100);
      if (
        status.amountMinor !== null &&
        (status.amountMinor !== expected ||
          (status.currency !== null && status.currency !== 'JMD'))
      ) {
        this.logger.warn(
          `HandyPay session ${sessionId} amount/currency mismatch for order ${order.orderNumber}: got ${status.amountMinor} ${status.currency}, expected ${expected} JMD`,
        );
        return { received: true };
      }
      await this.prisma.order.update({
        where: { id: order.id },
        data: { status: 'PAID', paymentStatus: 'PAID' },
      });
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'PAID' },
      });
      await this.commission.applyOnFirstPaid(order.id);
      this.logger.log(
        `Order ${order.orderNumber} confirmed PAID via HandyPay webhook.`,
      );
    } else if (status.failed && payment.status === 'PENDING') {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'EXPIRED' },
      });
    }
    return { received: true };
  }
}
