import { Global, Module } from '@nestjs/common';
import { DimePayService } from './dimepay.service';
import { DimePayWebhookController } from './dimepay-webhook.controller';
import { HandyPayService } from './handypay.service';
import { HandyPayWebhookController } from './handypay-webhook.controller';

@Global()
@Module({
  controllers: [DimePayWebhookController, HandyPayWebhookController],
  providers: [DimePayService, HandyPayService],
  exports: [DimePayService, HandyPayService],
})
export class PaymentsModule {}
