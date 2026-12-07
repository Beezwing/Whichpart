"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiError } from "../../../lib/api";
import { useAuth } from "../../../lib/auth-context";
import { Alert, Badge, Button, Card } from "../../../components/ui";
import { SupplierTabs } from "../../../components/supplier-tabs";

interface Plan {
  id: string;
  name: string;
  billingPeriod: string;
  price: string;
  currency: string;
  commissionRate: string;
  trialDays: number;
}
interface SubscriptionRow {
  id: string;
  status: string;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  cancelledAt: string | null;
  handypaySubscriptionId: string | null;
  plan: Plan;
}
interface Invoice {
  id: string;
  periodStart: string;
  periodEnd: string;
  serviceFeeAmount: string;
  commissionAmount: string;
  totalDue: string;
  currency: string;
  status: string;
  paidAt: string | null;
}

const INVOICE_STATUS_TONE: Record<string, "neutral" | "good" | "warn"> = {
  PENDING: "warn",
  PAID: "good",
  WAIVED: "neutral",
};

const STATUS_TONE: Record<string, "neutral" | "good" | "warn" | "bad"> = {
  TRIAL: "warn",
  ACTIVE: "good",
  PAST_DUE: "bad",
  CANCELLED: "neutral",
  EXPIRED: "bad",
  SUSPENDED: "bad",
};

export default function SubscriptionPage() {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();
  const [subscription, setSubscription] = useState<SubscriptionRow | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [payingId, setPayingId] = useState<string | null>(null);
  const [consentText, setConsentText] = useState<string | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [subscribing, setSubscribing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [justSubscribed, setJustSubscribed] = useState(false);

  const load = useCallback(async () => {
    try {
      const [sub, planList, invoiceList] = await Promise.all([
        api.get<SubscriptionRow | null>("/suppliers/me/subscription"),
        api.get<Plan[]>("/subscription-plans"),
        api.get<Invoice[]>("/suppliers/me/invoices"),
      ]);
      setSubscription(sub);
      setPlans(planList);
      setInvoices(invoiceList);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't load your subscription.");
    } finally {
      setLoading(false);
    }
  }, []);

  const planId = subscription?.plan.id;
  useEffect(() => {
    if (!planId) return;
    api
      .get<{ text: string }>(`/suppliers/me/subscription/consent/${planId}`)
      .then((r) => setConsentText(r.text))
      .catch(() => setConsentText(null));
  }, [planId]);

  useEffect(() => {
    setJustSubscribed(new URLSearchParams(window.location.search).get("subscribed") === "1");
  }, []);

  const confirming = justSubscribed && !!subscription && !subscription.handypaySubscriptionId;
  useEffect(() => {
    if (!confirming) return;
    const timer = window.setInterval(() => void load(), 5000);
    const stop = window.setTimeout(() => window.clearInterval(timer), 120_000);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(stop);
    };
  }, [confirming, load]);

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      router.push("/login");
      return;
    }
    void load();
  }, [authLoading, user, router, load]);

  async function switchPlan(planId: string) {
    setBusy(true);
    setError(null);
    try {
      await api.post("/suppliers/me/subscription/plan", { planId });
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't switch plans.");
    } finally {
      setBusy(false);
    }
  }

  async function subscribe() {
    setSubscribing(true);
    setError(null);
    try {
      const { url } = await api.post<{ url: string }>("/suppliers/me/subscription/subscribe", {
        acceptRecurring: true,
      });
      window.location.href = url;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't start the payment.");
      setSubscribing(false);
    }
  }

  async function cancelAutoPay() {
    const message =
      subscription?.status === "PAST_DUE"
        ? "Stop automatic payments? Your card won't be tried again, and your items stay hidden until you subscribe again."
        : "Stop automatic payments? Your plan stays active until the end of the period you've paid for.";
    if (!window.confirm(message)) return;
    setCancelling(true);
    setError(null);
    try {
      await api.post("/suppliers/me/subscription/cancel", {});
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't cancel.");
    } finally {
      setCancelling(false);
    }
  }

  async function payInvoice(id: string) {
    setPayingId(id);
    setError(null);
    try {
      const { url } = await api.post<{ url: string }>(`/suppliers/me/invoices/${id}/pay`, {});
      window.location.href = url;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't start the payment.");
      setPayingId(null);
      await load();
    }
  }

  if (authLoading || loading) {
    return <main className="mx-auto max-w-2xl flex-1 px-6 py-12 text-sm text-[var(--muted)]">Loading…</main>;
  }

  return (
    <main className="mx-auto max-w-2xl flex-1 px-6 py-12">
      <h1 className="mb-2 text-2xl font-semibold">Subscription</h1>
      <SupplierTabs />

      {error && (
        <div className="mb-4">
          <Alert variant="error">{error}</Alert>
        </div>
      )}

      {confirming && (
        <div className="mb-4">
          <Alert variant="info">
            Thanks — we&apos;re confirming your payment with HandyPay. This page updates by itself. Please don&apos;t pay
            again.
          </Alert>
        </div>
      )}

      {subscription ? (
        <Card className="mb-6">
          <div className="mb-3 flex items-center justify-between">
            <p className="font-medium">{subscription.plan.name} plan</p>
            <Badge tone={STATUS_TONE[subscription.status] ?? "neutral"}>{subscription.status}</Badge>
          </div>
          <dl className="grid grid-cols-2 gap-2 text-sm text-[var(--muted)]">
            <div>
              <dt className="text-xs uppercase">Price</dt>
              <dd>
                ${subscription.plan.price} {subscription.plan.currency} /{" "}
                {subscription.plan.billingPeriod.toLowerCase()}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase">Commission</dt>
              <dd>{(Number(subscription.plan.commissionRate) * 100).toFixed(1)}% per sale</dd>
            </div>
            {subscription.status === "TRIAL" && subscription.trialEndsAt && (
              <div>
                <dt className="text-xs uppercase">Trial ends</dt>
                <dd>{new Date(subscription.trialEndsAt).toLocaleDateString()}</dd>
              </div>
            )}
            {subscription.currentPeriodEnd && (
              <div>
                <dt className="text-xs uppercase">{subscription.cancelledAt ? "Ends" : "Renews"}</dt>
                <dd>{new Date(subscription.currentPeriodEnd).toLocaleDateString()}</dd>
              </div>
            )}
          </dl>
        </Card>
      ) : (
        <Alert variant="info">Your subscription will start automatically once your application is approved.</Alert>
      )}

      {subscription && subscription.handypaySubscriptionId && subscription.status === "ACTIVE" ? (
        <Card className="mb-6">
          <p className="font-medium">Automatic payments are {subscription.cancelledAt ? "off" : "on"}</p>
          <p className="mt-1 text-sm text-[var(--muted)]">
            {subscription.cancelledAt
              ? `Cancelled — your plan stays active until ${subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd).toLocaleDateString() : "the end of the period you paid for"}, then stops.`
              : `Your card is charged ${subscription.plan.currency} ${subscription.plan.price} every ${subscription.plan.billingPeriod === "ANNUAL" ? "year" : "month"}${subscription.currentPeriodEnd ? `; next charge ${new Date(subscription.currentPeriodEnd).toLocaleDateString()}` : ""}.`}
          </p>
          {!subscription.cancelledAt && (
            <div className="mt-3">
              <Button variant="secondary" disabled={cancelling} onClick={() => void cancelAutoPay()}>
                {cancelling ? "Cancelling…" : "Cancel automatic payments"}
              </Button>
            </div>
          )}
        </Card>
      ) : subscription && !confirming ? (
        <Card className="mb-6">
          <p className="font-medium">
            {subscription.status === "TRIAL"
              ? "Start your paid plan"
              : subscription.status === "PAST_DUE"
                ? "Your last payment didn't go through"
                : subscription.status === "CANCELLED"
                  ? "Your plan has ended"
                  : "Your free trial has ended"}
          </p>
          {subscription.status !== "TRIAL" && (
            <p className="mt-1 text-sm text-[var(--muted)]">
              Your items are hidden from buyers. They show again as soon as your payment is confirmed.
            </p>
          )}
          {subscription.status === "TRIAL" && subscription.trialEndsAt && (
            <p className="mt-1 text-sm text-[var(--muted)]">
              Your free trial runs until {new Date(subscription.trialEndsAt).toLocaleDateString()}. You can subscribe now
              or any time before then — you&apos;re charged when you subscribe. If you haven&apos;t paid when the trial
              ends, your items are hidden from buyers.
            </p>
          )}
          {consentText && (
            <label className="mt-3 flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={agreed}
                onChange={(e) => setAgreed(e.target.checked)}
              />
              <span>{consentText}</span>
            </label>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button disabled={!agreed || subscribing || !consentText} onClick={() => void subscribe()}>
              {subscribing
                ? "Opening HandyPay…"
                : `Subscribe — pay ${subscription.plan.currency} ${subscription.plan.price}`}
            </Button>
            {subscription.status === "PAST_DUE" && subscription.handypaySubscriptionId && (
              <Button variant="secondary" disabled={cancelling} onClick={() => void cancelAutoPay()}>
                {cancelling ? "Cancelling…" : "Cancel automatic payments"}
              </Button>
            )}
          </div>
        </Card>
      ) : null}

      <h2 className="mb-3 text-lg font-medium">Available plans</h2>
      <p className="mb-4 text-xs text-[var(--muted)]">
        Pay monthly, or the year upfront on the Annual plan — either way, a {(Number(plans[0]?.commissionRate ?? 0) * 100).toFixed(1)}%
        commission applies per sale. The plan fee is charged automatically by card through HandyPay once you subscribe, and you can cancel
        any time. Sales commission is billed on a monthly statement (see below), which you pay online with HandyPay.
      </p>
      <div className="grid grid-cols-2 gap-4">
        {plans.map((plan) => {
          const isCurrent = subscription?.plan.id === plan.id;
          return (
            <Card key={plan.id}>
              <p className="font-medium">{plan.name}</p>
              <p className="text-2xl font-semibold">
                ${plan.price} {plan.currency}
              </p>
              <p className="mb-3 text-xs text-[var(--muted)]">/ {plan.billingPeriod.toLowerCase()}</p>
              <Button
                variant={isCurrent ? "secondary" : "primary"}
                disabled={isCurrent || busy || !subscription}
                onClick={() => void switchPlan(plan.id)}
              >
                {isCurrent ? "Current plan" : "Switch to this plan"}
              </Button>
            </Card>
          );
        })}
      </div>

      <h2 className="mb-3 mt-8 text-lg font-medium">Statements</h2>
      {invoices.length === 0 ? (
        <p className="text-sm text-[var(--muted)]">No statements yet — these appear after your first full month.</p>
      ) : (
        <div className="flex flex-col gap-3">
          {invoices.map((inv) => (
            <Card key={inv.id}>
              <div className="mb-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <p className="font-medium">
                  {new Date(inv.periodStart).toLocaleDateString(undefined, { month: "long", year: "numeric" })}
                </p>
                <Badge tone={INVOICE_STATUS_TONE[inv.status] ?? "neutral"}>{inv.status}</Badge>
              </div>
              <dl className="grid grid-cols-3 gap-2 text-sm text-[var(--muted)]">
                <div>
                  <dt className="text-xs uppercase">Service fee</dt>
                  <dd>
                    ${inv.serviceFeeAmount} {inv.currency}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs uppercase">Commission</dt>
                  <dd>
                    ${inv.commissionAmount} {inv.currency}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs uppercase">Total due</dt>
                  <dd className="font-medium text-[var(--foreground)]">
                    ${inv.totalDue} {inv.currency}
                  </dd>
                </div>
              </dl>
              {inv.status === "PENDING" && (
                <div className="mt-3">
                  <Button disabled={payingId === inv.id} onClick={() => void payInvoice(inv.id)}>
                    {payingId === inv.id ? "Opening HandyPay…" : "Pay now"}
                  </Button>
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
    </main>
  );
}
