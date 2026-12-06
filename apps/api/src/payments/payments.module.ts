import { Global, Module } from '@nestjs/common';
import { DimePayService } from './dimepay.service';
import { DimePayWebhookController } from './dimepay-webhook.controller';
import { HandyPayService } from './handypay.service';
import { HandyPayWebhookController } from './handypay-webhook.controller';
import { HandyPayBillingWebhookController } from './handypay-billing-webhook.controller';
import { PlatformBillingService } from './platform-billing.service';

@Global()
@Module({
  controllers: [
    DimePayWebhookController,
    HandyPayWebhookController,
    HandyPayBillingWebhookController,
  ],
  providers: [DimePayService, HandyPayService, PlatformBillingService],
  exports: [DimePayService, HandyPayService, PlatformBillingService],
})
export class PaymentsModule {}
