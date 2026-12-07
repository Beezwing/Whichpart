import {
  BadRequestException,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { HandyPayService, type HandyPaySubscription } from './handypay.service';

/** Higher wins when several HandyPay subscriptions share one record of ours. */
function liveness(status: string): number {
  if (['active', 'trialing', 'paid'].includes(status)) return 3;
  if (['past_due', 'unpaid', 'incomplete'].includes(status)) return 2;
  return 1;
}

function latestPerSubscription(
  remote: HandyPaySubscription[],
): HandyPaySubscription[] {
  const best = new Map<string, HandyPaySubscription>();
  const ends = (r: HandyPaySubscription) => r.currentPeriodEnd?.getTime() ?? 0;
  for (const r of remote) {
    const ours = r.metadata.subscription_id;
    if (!ours || r.metadata.kind !== 'supplier_subscription') continue;
    const current = best.get(ours);
    if (
      !current ||
      liveness(r.status) > liveness(current.status) ||
      (liveness(r.status) === liveness(current.status) &&
        ends(r) > ends(current))
    ) {
      best.set(ours, r);
    }
  }
  return [...best.values()];
}

/**
 * Supplier statements (monthly service fee + commission) are collected into
 * the MARKETPLACE's own HandyPay account -- unlike customer sales, which go
 * to each supplier's own account. Configured with two variables:
 *   PLATFORM_HANDYPAY_API_KEY          hp_live_... key for our account
 *   PLATFORM_HANDYPAY_WEBHOOK_SECRET   signing secret of the endpoint
 *                                      /api/webhooks/handypay-billing
 */
@Injectable()
export class PlatformBillingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlatformBillingService.name);
  private timer?: NodeJS.Timeout;

  /**
   * Webhooks can be missed (or not subscribed to renewal events at all), so
   * renewals, failures and cancellations are also picked up every 5 minutes:
   * an unpaid supplier's items are hidden, and a paid one's restored, with no
   * grace period. (HandyPay allows 1,000 requests an hour.)
   */
  onModuleInit() {
    const run = () => {
      this.syncSubscriptions().catch((err: unknown) =>
        this.logger.warn(`Scheduled subscription sync failed: ${String(err)}`),
      );
    };
    // Once shortly after each restart (so frequent deploys don't keep
    // pushing the check back), then every 5 minutes.
    setTimeout(run, 20_000).unref();
    this.timer = setInterval(run, 5 * 60 * 1000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly handyPay: HandyPayService,
  ) {}

  get apiKey(): string | undefined {
    return process.env.PLATFORM_HANDYPAY_API_KEY?.trim() || undefined;
  }

  get webhookSecret(): string | undefined {
    return process.env.PLATFORM_HANDYPAY_WEBHOOK_SECRET?.trim() || undefined;
  }

  /**
   * Marks the statement paid if HandyPay says its session was, for exactly
   * the amount due in JMD. Safe to call repeatedly (webhook, supplier
   * returning to the site, the statements list).
   */
  async settleIfPaid(invoiceId: string): Promise<boolean> {
    const key = this.apiKey;
    if (!key) return false;
    const invoice = await this.prisma.supplierInvoice.findUnique({
      where: { id: invoiceId },
    });
    if (!invoice || invoice.status !== 'PENDING' || !invoice.providerReference)
      return false;
    const session = await this.handyPay.getSession(
      key,
      invoice.providerReference,
    );
    if (!session?.paid) return false;
    const expected = Math.round(Number(invoice.totalDue) * 100);
    if (
      invoice.currency !== 'JMD' ||
      (session.amountMinor !== null && session.amountMinor !== expected) ||
      (session.currency !== null && session.currency !== 'JMD')
    ) {
      this.logger.warn(
        `HandyPay session for statement ${invoice.id} paid but amount/currency mismatch: ${session.amountMinor} ${session.currency}, expected ${expected} JMD`,
      );
      return false;
    }
    const res = await this.prisma.supplierInvoice.updateMany({
      where: { id: invoice.id, status: 'PENDING' },
      data: { status: 'PAID', paidAt: new Date() },
    });
    if (res.count) {
      this.logger.log(`Statement ${invoice.id} confirmed PAID via HandyPay.`);
    }
    return res.count > 0;
  }

  /** The hosted payment page for one of this supplier's pending statements. */
  async startPayment(
    supplier: { id: string; email: string; tradingName: string },
    invoiceId: string,
  ): Promise<{ url: string }> {
    const key = this.apiKey;
    if (!key) {
      throw new BadRequestException(
        "Online payment of statements isn't available yet.",
      );
    }
    const invoice = await this.prisma.supplierInvoice.findFirst({
      where: { id: invoiceId, supplierId: supplier.id },
    });
    if (!invoice) throw new BadRequestException('Statement not found.');
    if (invoice.status !== 'PENDING') {
      throw new BadRequestException('This statement has already been settled.');
    }
    if (invoice.currency !== 'JMD') {
      throw new BadRequestException(
        "This statement can't be paid online. Please contact support.",
      );
    }

    // Reuse a session that is still open (or notice it was already paid).
    if (invoice.providerReference) {
      if (await this.settleIfPaid(invoice.id)) {
        throw new BadRequestException('This statement has just been paid.');
      }
      const existing = await this.handyPay
        .getSession(key, invoice.providerReference)
        .catch(() => null);
      if (existing?.url && !existing.failed) return { url: existing.url };
    }

    const month = invoice.periodStart.toLocaleDateString('en-US', {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
    const web = process.env.WEB_APP_ORIGIN ?? 'http://localhost:3000';
    const session = await this.handyPay.createCheckout(key, {
      orderId: invoice.id,
      orderNumber: `STATEMENT-${invoice.id.slice(0, 8)}`,
      total: Number(invoice.totalDue),
      currency: 'JMD',
      customerEmail: supplier.email,
      description: `Which Part? statement for ${month} - ${supplier.tradingName}`,
      returnUrl: `${web}/supplier/subscription`,
      metadata: { invoice_id: invoice.id, supplier_id: supplier.id },
    });
    if (!session) {
      throw new BadRequestException(
        "Couldn't start the payment. Please try again in a moment.",
      );
    }
    await this.prisma.supplierInvoice.update({
      where: { id: invoice.id },
      data: { providerReference: session.sessionId },
    });
    return { url: session.url };
  }

  // ---------- Recurring subscription fee ----------

  /** Version of the wording below; bump it when the wording changes. */
  static readonly CONSENT_VERSION = 'recurring-v2';

  static consentText(plan: {
    name: string;
    price: unknown;
    currency: string;
    billingPeriod: string;
  }): string {
    const every = plan.billingPeriod === 'ANNUAL' ? 'year' : 'month';
    const amount = Number(plan.price).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    return (
      `I authorise Which Part? to charge my card ${plan.currency} ${amount} today and then every ${every} for the ${plan.name} plan, automatically, until I cancel. ` +
      `I can cancel at any time from the Subscription page; cancelling stops future charges and my plan stays active until the end of the period I have already paid for. ` +
      `If a payment fails or is not made, my items are hidden from buyers immediately, with no grace period, until payment is made. ` +
      `The sales commission is billed separately on my monthly statement, and I have read the Seller Agreement.`
    );
  }

  /** Starts (or restarts) the supplier's paid plan: records consent, returns the HandyPay card page. */
  async startSubscription(
    supplier: { id: string; email: string; tradingName: string },
    subscriptionId: string,
  ): Promise<{ url: string }> {
    const key = this.apiKey;
    if (!key) {
      throw new BadRequestException(
        "Online subscription payment isn't available yet.",
      );
    }
    // An earlier checkout may already have gone through without us hearing
    // yet: look first, so nobody ends up subscribed (and charged) twice.
    await this.syncSubscriptions().catch(() => undefined);
    const sub = await this.prisma.subscription.findFirst({
      where: { id: subscriptionId, supplierId: supplier.id },
      include: { plan: true },
    });
    if (!sub) throw new BadRequestException('Subscription not found.');
    if (sub.handypaySubscriptionId && sub.status === 'ACTIVE') {
      throw new BadRequestException('Your subscription is already active.');
    }
    if (sub.plan.currency !== 'JMD') {
      throw new BadRequestException(
        "This plan can't be paid online. Please contact support.",
      );
    }
    // A subscription whose payment failed is still trying the card. End it
    // before starting another, so the supplier can never be charged by both.
    if (sub.handypaySubscriptionId && sub.status === 'PAST_DUE') {
      if (
        !(await this.handyPay.cancelSubscription(
          key,
          sub.handypaySubscriptionId,
          { atPeriodEnd: false },
        ))
      ) {
        throw new BadRequestException(
          "Couldn't close your previous payment. Please try again in a moment.",
        );
      }
      await this.prisma.subscription.update({
        where: { id: sub.id },
        data: { handypaySubscriptionId: null },
      });
    }
    const web = process.env.WEB_APP_ORIGIN ?? 'http://localhost:3000';
    const session = await this.handyPay.createSubscriptionCheckout(key, {
      amount: Number(sub.plan.price),
      currency: 'JMD',
      interval: sub.plan.billingPeriod === 'ANNUAL' ? 'year' : 'month',
      name: `Which Part? ${sub.plan.name} plan`,
      customerEmail: supplier.email,
      successUrl: `${web}/supplier/subscription?subscribed=1`,
      cancelUrl: `${web}/supplier/subscription`,
      metadata: {
        kind: 'supplier_subscription',
        subscription_id: sub.id,
        supplier_id: supplier.id,
      },
    });
    if (!session) {
      throw new BadRequestException(
        "Couldn't start the payment. Please try again in a moment.",
      );
    }
    await this.prisma.subscription.update({
      where: { id: sub.id },
      data: {
        checkoutReference: session.sessionId,
        // Any earlier subscription is over; the page shows "confirming" until
        // this one appears.
        handypaySubscriptionId: null,
        cancelledAt: null,
        consentAt: new Date(),
        consentVersion: PlatformBillingService.CONSENT_VERSION,
        consentText: PlatformBillingService.consentText(sub.plan),
      },
    });
    return { url: session.url };
  }

  /**
   * Pulls HandyPay's subscriptions and updates ours: a checkout that
   * finished becomes ACTIVE, a failed renewal PAST_DUE, a cancelled one
   * stops renewing. Matching is by the subscription_id we put in the
   * checkout's metadata, so one supplier's payment can never activate
   * another's plan. Safe to run as often as needed.
   */
  async syncSubscriptions(): Promise<void> {
    const key = this.apiKey;
    if (!key) return;
    const remote = await this.handyPay.listSubscriptions(key);
    // One we think is paying (or owing) that isn't listed is looked up
    // directly, so a failure, cancellation or recovery is never missed.
    const listed = new Set(remote.map((r) => r.id));
    const known = await this.prisma.subscription.findMany({
      where: {
        status: { in: ['ACTIVE', 'PAST_DUE'] },
        handypaySubscriptionId: { not: null },
      },
      select: { handypaySubscriptionId: true },
    });
    for (const k of known) {
      const id = k.handypaySubscriptionId;
      if (!id || listed.has(id)) continue;
      const one = await this.handyPay.getSubscriptionById(key, id);
      if (one) remote.push(one);
    }
    // A supplier who paid again after a failure or cancellation has more than
    // one HandyPay subscription for the same record of ours: only the live one
    // counts, or the dead one would hide a paid-up supplier.
    for (const r of latestPerSubscription(remote)) {
      const ours = r.metadata.subscription_id;
      const sub = await this.prisma.subscription.findUnique({
        where: { id: ours },
      });
      if (!sub) {
        // Still at HandyPay but its supplier is gone here: if it isn't set
        // to cancel, someone may keep being charged.
        const ends = r.cancelAtPeriodEnd || r.status.startsWith('cancel');
        this.logger[ends ? 'log' : 'warn'](
          `Unmatched HandyPay subscription ${r.id}: status=${r.status} cancelAtPeriodEnd=${String(r.cancelAtPeriodEnd)} periodEnd=${r.currentPeriodEnd?.toISOString() ?? 'n/a'}`,
        );
        continue;
      }
      // An ended subscription we've already let go of must not re-attach while
      // its replacement is still being confirmed.
      if (!sub.handypaySubscriptionId && liveness(r.status) === 1) continue;
      this.logger.log(
        `HandyPay subscription ${r.id}: status=${r.status} cancelAtPeriodEnd=${String(r.cancelAtPeriodEnd)} periodEnd=${r.currentPeriodEnd?.toISOString() ?? 'n/a'} keys=${Object.keys(r.raw).join(',')}`,
      );
      const data: Record<string, unknown> = { handypaySubscriptionId: r.id };
      if (r.currentPeriodEnd) data.currentPeriodEnd = r.currentPeriodEnd;
      if (['active', 'trialing', 'paid'].includes(r.status)) {
        data.status = 'ACTIVE';
        data.gracePeriodEndsAt = null;
        // Follows HandyPay, so paying again clears an earlier cancellation.
        if (!r.cancelAtPeriodEnd) data.cancelledAt = null;
        else if (!sub.cancelledAt) data.cancelledAt = new Date();
      } else if (['past_due', 'unpaid', 'incomplete'].includes(r.status)) {
        data.status = 'PAST_DUE';
      } else if (['canceled', 'cancelled', 'ended'].includes(r.status)) {
        data.status = 'CANCELLED';
        if (!sub.cancelledAt) data.cancelledAt = new Date();
      } else {
        continue;
      }
      await this.prisma.subscription.update({ where: { id: sub.id }, data });
    }
  }

  /**
   * Stops auto-renewal at the end of the paid period. After a failed payment
   * there is no paid period left, so it ends at once and the card isn't tried
   * again.
   */
  async cancelSubscription(supplierId: string): Promise<void> {
    const key = this.apiKey;
    const sub = await this.prisma.subscription.findFirst({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
    });
    if (!sub?.handypaySubscriptionId) {
      throw new BadRequestException('There is no automatic payment to cancel.');
    }
    const owing = sub.status === 'PAST_DUE';
    if (sub.cancelledAt && !owing) return;
    if (
      !key ||
      !(await this.handyPay.cancelSubscription(
        key,
        sub.handypaySubscriptionId,
        { atPeriodEnd: !owing },
      ))
    ) {
      throw new BadRequestException(
        "Couldn't cancel just now. Please try again in a moment.",
      );
    }
    await this.prisma.subscription.update({
      where: { id: sub.id },
      data: {
        cancelledAt: new Date(),
        ...(owing ? { status: 'CANCELLED' as const } : {}),
      },
    });
  }
}
