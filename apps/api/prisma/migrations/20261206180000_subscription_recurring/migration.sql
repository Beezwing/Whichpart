ALTER TABLE "Subscription" ADD COLUMN "handypaySubscriptionId" TEXT;
ALTER TABLE "Subscription" ADD COLUMN "checkoutReference" TEXT;
ALTER TABLE "Subscription" ADD COLUMN "consentAt" TIMESTAMP(3);
ALTER TABLE "Subscription" ADD COLUMN "consentVersion" TEXT;
ALTER TABLE "Subscription" ADD COLUMN "consentText" TEXT;
