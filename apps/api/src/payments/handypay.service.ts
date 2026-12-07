import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';

const HANDYPAY_API = 'https://api.handypay.me/api/v1';

/** HandyPay's hosted pages: its own domain or Stripe Checkout, which it runs on. */
const isHandyPayHost = (host: string) =>
  /(^|\.)handypay\.me$/.test(host) || host === 'checkout.stripe.com';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export interface CreateHandyPaySessionInput {
  orderId: string;
  orderNumber: string;
  /** Whole currency units (e.g. JMD 9000.50); converted to the smallest unit. */
  total: number;
  currency: string;
  customerEmail: string;
  description: string;
  /** Where HandyPay sends the customer afterwards; defaults to the order page. */
  returnUrl?: string;
  /** Extra metadata; order_id / order_number are always set. */
  metadata?: Record<string, string>;
}

export interface HandyPaySubscription {
  id: string;
  /** Lower-cased HandyPay/Stripe-style status: active, trialing, past_due, canceled... */
  status: string;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: Date | null;
  metadata: Record<string, string>;
  raw: Record<string, unknown>;
}

export interface HandyPaySessionStatus {
  paid: boolean;
  /** Terminal failure (expired / failed) -- the customer must start again. */
  failed: boolean;
  /** Smallest currency unit, as HandyPay reports it. */
  amountMinor: number | null;
  currency: string | null;
  orderId: string | null;
  /** Hosted payment page, while the session can still be paid. */
  url: string | null;
}

/**
 * Per-supplier HandyPay account (the marketplace never holds sale funds):
 * every call uses the supplier's own API key. Parsing mirrors the HandyPay
 * integration already running live in Steward -- results come wrapped as
 * { success, data }, a session carries an id + hosted url, and only a
 * "paid" status counts as money received.
 *
 * A webhook body is never trusted for the outcome: it only says WHICH
 * session to look at, and the result always comes from GET
 * /payment-sessions/:id using the supplier's key (see
 * handypay-webhook.controller.ts).
 */
@Injectable()
export class HandyPayService {
  private readonly logger = new Logger(HandyPayService.name);

  constructor(private readonly config: ConfigService) {}

  private get webAppOrigin(): string {
    return this.config.get<string>('WEB_APP_ORIGIN', 'http://localhost:3000');
  }

  private headers(apiKey: string) {
    return {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      accept: 'application/json',
    };
  }

  static looksLikeKey(apiKey: string): boolean {
    return /^hp_(live|test)_[A-Za-z0-9_-]{8,}$/.test(apiKey);
  }

  /** HandyPay wraps results as { success, data }; accept either shape. */
  private unwrap(json: unknown): Record<string, unknown> {
    const root = (json ?? {}) as Record<string, unknown>;
    const d = (root.data ?? root) as Record<string, unknown>;
    return (d.session ?? d.payment_session ?? d) as Record<string, unknown>;
  }

  private sessionId(s: Record<string, unknown>): string | null {
    if (typeof s.id === 'string') return s.id;
    if (typeof s.session_id === 'string') return s.session_id;
    return null;
  }

  /**
   * Confirms the key is genuinely accepted before we mark the account
   * CONNECTED: looking up a session that can't exist returns 404 with a
   * good key and 401 with a bad one. Anything else (network hiccup, 5xx)
   * isn't treated as a rejection so a supplier isn't blocked by a bad
   * moment on HandyPay's side.
   */
  async verifyCredentials(
    apiKey: string,
  ): Promise<{ valid: boolean; reason?: string }> {
    if (!HandyPayService.looksLikeKey(apiKey)) {
      return {
        valid: false,
        reason:
          'That doesn\'t look like a HandyPay API key (it should start with "hp_live_" or "hp_test_").',
      };
    }
    try {
      const res = await fetch(
        `${HANDYPAY_API}/payment-sessions/cs_verify_00000000`,
        { method: 'GET', headers: this.headers(apiKey) },
      );
      if (res.status === 401 || res.status === 403) {
        return { valid: false, reason: 'HandyPay rejected the API key.' };
      }
      return { valid: true };
    } catch (err: unknown) {
      this.logger.warn(
        `HandyPay credential check failed to complete: ${String(err)}`,
      );
      return { valid: true };
    }
  }

  /**
   * Hosted checkout for a RECURRING charge (inline pricing: the amount and
   * schedule are ours, nothing is stored in HandyPay's catalogue). The
   * customer sees the schedule and enters their card on HandyPay's page;
   * HandyPay then charges it every interval until cancelled.
   */
  async createSubscriptionCheckout(
    apiKey: string,
    input: {
      amount: number;
      currency: string;
      interval: 'month' | 'year';
      name: string;
      customerEmail: string;
      successUrl: string;
      cancelUrl: string;
      metadata: Record<string, string>;
    },
  ): Promise<{ url: string; sessionId: string } | null> {
    const amount = Math.round(input.amount * 100);
    if (!Number.isSafeInteger(amount) || amount <= 0) return null;
    try {
      const res = await fetch(`${HANDYPAY_API}/subscription-sessions`, {
        method: 'POST',
        headers: this.headers(apiKey),
        body: JSON.stringify({
          amount_cents: amount,
          currency: input.currency.toLowerCase(),
          interval: input.interval,
          interval_count: 1,
          name: input.name.slice(0, 120),
          quantity: 1,
          customer_email: input.customerEmail || undefined,
          success_url: input.successUrl,
          cancel_url: input.cancelUrl,
          metadata: input.metadata,
        }),
      });
      const json: unknown = await res.json().catch(() => null);
      const s = this.unwrap(json);
      const id = this.sessionId(s);
      const url =
        typeof s.url === 'string'
          ? s.url
          : typeof s.checkout_url === 'string'
            ? s.checkout_url
            : '';
      if ((res.status !== 200 && res.status !== 201) || !id) {
        this.logger.warn(
          `HandyPay subscription checkout failed: HTTP ${res.status} ${JSON.stringify(json).slice(0, 300)}`,
        );
        return null;
      }
      let host = '';
      try {
        host = new URL(url).host;
      } catch {
        /* not a URL */
      }
      if (!url.startsWith('https://') || !isHandyPayHost(host)) {
        this.logger.warn('HandyPay returned an unexpected subscription page');
        return null;
      }
      return { url, sessionId: id };
    } catch (err: unknown) {
      this.logger.warn(
        `HandyPay subscription checkout errored: ${String(err)}`,
      );
      return null;
    }
  }

  /**
   * The merchant's subscriptions, normalised. HandyPay's payload isn't
   * fully documented, so every field is read defensively.
   */
  async listSubscriptions(apiKey: string): Promise<HandyPaySubscription[]> {
    const res = await fetch(`${HANDYPAY_API}/subscriptions?limit=100`, {
      method: 'GET',
      headers: this.headers(apiKey),
    });
    if (res.status !== 200) {
      throw new Error(`HandyPay subscription list failed (HTTP ${res.status})`);
    }
    const json: unknown = await res.json().catch(() => null);
    const root = (json ?? {}) as Record<string, unknown>;
    const data = (root.data ?? root) as unknown;
    const arr: unknown[] = Array.isArray(data)
      ? data
      : Array.isArray((data as Record<string, unknown>)?.data)
        ? ((data as Record<string, unknown>).data as unknown[])
        : Array.isArray((data as Record<string, unknown>)?.subscriptions)
          ? ((data as Record<string, unknown>).subscriptions as unknown[])
          : [];
    return arr.map((raw) => this.normaliseSubscription(raw));
  }

  private normaliseSubscription(raw: unknown): HandyPaySubscription {
    const o = (raw ?? {}) as Record<string, unknown>;
    const meta = (o.metadata ?? {}) as Record<string, unknown>;
    const end = o.current_period_end ?? o.currentPeriodEnd ?? o.period_end;
    let currentPeriodEnd: Date | null = null;
    if (typeof end === 'number') {
      currentPeriodEnd = new Date(end < 1e12 ? end * 1000 : end);
    } else if (typeof end === 'string' && end) {
      const d = new Date(end);
      currentPeriodEnd = Number.isNaN(d.getTime()) ? null : d;
    }
    return {
      id: str(o.id),
      status: str(o.status).toLowerCase(),
      cancelAtPeriodEnd:
        o.cancel_at_period_end === true || o.cancelAtPeriodEnd === true,
      currentPeriodEnd,
      metadata: Object.fromEntries(
        Object.entries(meta).map(([k, v]) => [k, str(v)]),
      ),
      raw: o,
    };
  }

  /** One subscription by id -- used when it has dropped out of the list. */
  async getSubscriptionById(
    apiKey: string,
    id: string,
  ): Promise<HandyPaySubscription | null> {
    if (!/^[A-Za-z0-9_-]{4,255}$/.test(id)) return null;
    const res = await fetch(
      `${HANDYPAY_API}/subscriptions/${encodeURIComponent(id)}`,
      { method: 'GET', headers: this.headers(apiKey) },
    );
    if (res.status !== 200) return null;
    const s = this.unwrap(await res.json().catch(() => null));
    return typeof s.id === 'string' ? this.normaliseSubscription(s) : null;
  }

  /**
   * Cancels at the end of the period already paid for, or at once (which also
   * stops further attempts to collect a failed payment).
   */
  async cancelSubscription(
    apiKey: string,
    id: string,
    { atPeriodEnd = true }: { atPeriodEnd?: boolean } = {},
  ): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{4,255}$/.test(id)) return false;
    const res = await fetch(
      `${HANDYPAY_API}/subscriptions/${encodeURIComponent(id)}/cancel`,
      {
        method: 'POST',
        headers: this.headers(apiKey),
        body: JSON.stringify({ at_period_end: atPeriodEnd }),
      },
    );
    if (res.status !== 200 && res.status !== 201) {
      this.logger.warn(`HandyPay cancel failed (HTTP ${res.status})`);
      return false;
    }
    return true;
  }

  /** Creates a hosted checkout; null on any failure (order falls back to manual). */
  async createCheckout(
    apiKey: string,
    input: CreateHandyPaySessionInput,
  ): Promise<{ url: string; sessionId: string } | null> {
    const amount = Math.round(input.total * 100);
    if (!Number.isSafeInteger(amount) || amount <= 0) return null;
    const returnUrl =
      input.returnUrl ?? `${this.webAppOrigin}/orders/${input.orderId}`;
    try {
      const res = await fetch(`${HANDYPAY_API}/payment-sessions`, {
        method: 'POST',
        headers: this.headers(apiKey),
        body: JSON.stringify({
          line_items: [
            {
              name: input.description.slice(0, 120),
              amount,
              currency: input.currency.toLowerCase(),
              quantity: 1,
            },
          ],
          success_url: returnUrl,
          cancel_url: returnUrl,
          customer_email: input.customerEmail || undefined,
          // The customer pays exactly the order total shown at checkout.
          pass_fees_to_customer: false,
          metadata: {
            ...input.metadata,
            order_id: input.orderId,
            order_number: input.orderNumber,
          },
        }),
      });
      const json: unknown = await res.json().catch(() => null);
      const s = this.unwrap(json);
      const id = this.sessionId(s);
      const url =
        typeof s.url === 'string'
          ? s.url
          : typeof s.checkout_url === 'string'
            ? s.checkout_url
            : '';
      if ((res.status !== 200 && res.status !== 201) || !id) {
        this.logger.warn(
          `HandyPay session creation failed for order ${input.orderNumber}: HTTP ${res.status} ${JSON.stringify(json).slice(0, 300)}`,
        );
        return null;
      }
      let host = '';
      try {
        host = new URL(url).host;
      } catch {
        /* not a URL */
      }
      if (!url.startsWith('https://') || !isHandyPayHost(host)) {
        this.logger.warn(
          `HandyPay returned an unexpected payment page for ${input.orderNumber}`,
        );
        return null;
      }
      return { url, sessionId: id };
    } catch (err: unknown) {
      this.logger.warn(
        `HandyPay session creation errored for ${input.orderNumber}: ${String(err)}`,
      );
      return null;
    }
  }

  async getSession(
    apiKey: string,
    sessionId: string,
  ): Promise<HandyPaySessionStatus | null> {
    if (!/^[A-Za-z0-9_-]{6,255}$/.test(sessionId)) return null;
    const res = await fetch(
      `${HANDYPAY_API}/payment-sessions/${encodeURIComponent(sessionId)}`,
      { method: 'GET', headers: this.headers(apiKey) },
    );
    if (res.status === 404) return null;
    if (res.status !== 200) {
      throw new Error(`HandyPay session lookup failed (HTTP ${res.status})`);
    }
    const s = this.unwrap(await res.json().catch(() => null));
    const status = str(s.status).toLowerCase();
    const payment = str(s.payment_status).toLowerCase();
    const meta = (s.metadata ?? {}) as Record<string, unknown>;
    const total = s.amount_total ?? s.amount;
    // Only "paid" is money received; a completed session still waiting on
    // the bank stays open.
    const paid =
      payment === 'paid' ||
      payment === 'succeeded' ||
      status === 'paid' ||
      status === 'succeeded';
    return {
      paid,
      failed:
        !paid &&
        (status === 'expired' || payment === 'failed' || status === 'failed'),
      amountMinor:
        total == null || Number.isNaN(Number(total))
          ? null
          : Math.round(Number(total)),
      currency:
        typeof s.currency === 'string' ? s.currency.toUpperCase() : null,
      orderId: typeof meta.order_id === 'string' ? meta.order_id : null,
      url: (() => {
        const u = typeof s.url === 'string' ? s.url : str(s.checkout_url);
        try {
          return u.startsWith('https://') && isHandyPayHost(new URL(u).host)
            ? u
            : null;
        } catch {
          return null;
        }
      })(),
    };
  }

  /** X-HandyPay-Signature = "sha256=" + hex(HMAC-SHA256(endpoint_secret, raw_body)). */
  verifyWebhook(
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined,
    secret: string,
  ): Record<string, unknown> | null {
    if (!rawBody || !signatureHeader || !secret) return null;
    const [scheme, hex] = signatureHeader.split('=');
    if (scheme !== 'sha256' || !/^[0-9a-f]{64}$/.test(hex ?? '')) return null;
    const expected = createHmac('sha256', secret).update(rawBody).digest();
    if (!timingSafeEqual(expected, Buffer.from(hex, 'hex'))) return null;
    try {
      return JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  /** Which session a webhook is about. Its own amounts/statuses are not used. */
  static webhookSessionId(e: Record<string, unknown>): string | null {
    if (!str(e.type).startsWith('checkout.session.')) return null;
    const d = (e.data ?? {}) as Record<string, unknown>;
    const o = (d.object ?? d.session ?? d) as Record<string, unknown>;
    if (typeof o.id === 'string') return o.id;
    if (typeof o.session_id === 'string') return o.session_id;
    return typeof d.session_id === 'string' ? d.session_id : null;
  }
}
