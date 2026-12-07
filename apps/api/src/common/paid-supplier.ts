import type { Prisma } from '@prisma/client';

/**
 * How long after a billing period ends we wait to hear that the renewal went
 * through: HandyPay's card processor charges a renewal about an hour after the
 * period rolls over. This is NOT a grace period -- a payment HandyPay reports
 * as failed hides the supplier's items straight away.
 */
const RENEWAL_CONFIRMATION_MS = 2 * 60 * 60 * 1000;

/**
 * A supplier whose items buyers may see and buy: approved, and either inside
 * the free trial or paid up. Checked by date on every query, so a trial or a
 * paid period that runs out takes effect without waiting for any job.
 */
export function paidSupplierWhere(
  now: Date = new Date(),
): Prisma.SupplierWhereInput {
  const renewalCutoff = new Date(now.getTime() - RENEWAL_CONFIRMATION_MS);
  return {
    verificationStatus: 'APPROVED',
    subscriptions: {
      some: {
        OR: [
          { status: 'TRIAL', trialEndsAt: { gt: now } },
          // Renewing automatically.
          {
            status: 'ACTIVE',
            cancelledAt: null,
            OR: [
              { currentPeriodEnd: null },
              { currentPeriodEnd: { gt: renewalCutoff } },
            ],
          },
          // Cancelled: visible to the end of what was paid for.
          {
            status: 'ACTIVE',
            cancelledAt: { not: null },
            currentPeriodEnd: { gt: now },
          },
        ],
      },
    },
  };
}
