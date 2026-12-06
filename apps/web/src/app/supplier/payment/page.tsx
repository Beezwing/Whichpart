"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { paymentAccountSchema } from "@autoparts/shared";
import { api, ApiError } from "../../../lib/api";
import { useAuth } from "../../../lib/auth-context";
import { Alert, Badge, Button, Card, Field, Input } from "../../../components/ui";
import { SupplierTabs } from "../../../components/supplier-tabs";

type Provider = "LUNIPAY" | "FYGARO" | "DIMEPAY" | "HANDYPAY";

const PROVIDER_LABELS: Record<Provider, string> = {
  LUNIPAY: "LuniPay",
  FYGARO: "Fygaro",
  DIMEPAY: "DimePay",
  HANDYPAY: "HandyPay",
};

// Only these are offered to suppliers for now. The others still work in the
// API (and an account already connected keeps working) -- add one back here
// to offer it again.
const VISIBLE_PROVIDERS: Provider[] = ["HANDYPAY"];

interface PaymentAccount {
  provider: Provider;
  status: string;
  publicIdentifier: string;
  maskedApiKey: string | null;
  maskedApiSecret: string | null;
  connectedAt: string | null;
}

export default function PaymentPage() {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();
  const [account, setAccount] = useState<PaymentAccount | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    provider: VISIBLE_PROVIDERS[0],
    publicIdentifier: "",
    apiKey: "",
    apiSecret: "",
  });
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const isDimePay = form.provider === "DIMEPAY";
  const isHandyPay = form.provider === "HANDYPAY";
  const needsSecret = isDimePay || isHandyPay;
  const [supplierId, setSupplierId] = useState<string | null>(null);
  const webhookUrl =
    supplierId && typeof window !== "undefined"
      ? `${window.location.origin}/api/webhooks/handypay/${supplierId}`
      : null;

  const load = useCallback(async () => {
    try {
      const me = await api.get<{ id: string }>("/suppliers/me").catch(() => null);
      if (me?.id) setSupplierId(me.id);
      const res = await api.get<PaymentAccount | null>("/suppliers/me/payment-account");
      setAccount(res);
      if (res)
        setForm({
          provider: VISIBLE_PROVIDERS.includes(res.provider) ? res.provider : VISIBLE_PROVIDERS[0],
          publicIdentifier: VISIBLE_PROVIDERS.includes(res.provider) ? res.publicIdentifier : "",
          apiKey: "",
          apiSecret: "",
        });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't load your payment settings.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      router.push("/login");
      return;
    }
    void load();
  }, [authLoading, user, router, load]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setFieldErrors({});
    const parsed = paymentAccountSchema.safeParse({
      ...form,
      apiSecret: form.apiSecret || undefined,
    });
    if (!parsed.success) {
      const errs: Record<string, string> = {};
      for (const issue of parsed.error.issues) errs[issue.path[0] as string] = issue.message;
      setFieldErrors(errs);
      return;
    }
    setSaving(true);
    try {
      await api.put("/suppliers/me/payment-account", parsed.data);
      await load();
      setForm((f) => ({ ...f, apiKey: "", apiSecret: "" }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't save your payment connection.");
    } finally {
      setSaving(false);
    }
  }

  if (authLoading || loading) {
    return <main className="mx-auto max-w-2xl flex-1 px-6 py-12 text-sm text-[var(--muted)]">Loading…</main>;
  }

  return (
    <main className="mx-auto max-w-2xl flex-1 px-6 py-12">
      <h1 className="mb-2 text-2xl font-semibold">Payment settings</h1>
      <SupplierTabs />

      <Alert variant="info">
        Customer payments go straight to <strong>your own</strong> HandyPay account — the marketplace never holds or
        touches your sale proceeds. We check your API key with HandyPay before saving, and customers pay on
        HandyPay&apos;s hosted checkout page.
      </Alert>

      {error && (
        <div className="mt-4">
          <Alert variant="error">{error}</Alert>
        </div>
      )}

      {account && (
        <Card className="mt-6">
          <div className="flex items-center justify-between">
            <p className="font-medium">{PROVIDER_LABELS[account.provider]}</p>
            <Badge tone={account.status === "CONNECTED" ? "good" : "neutral"}>{account.status}</Badge>
          </div>
          <p className="mt-2 break-words text-sm text-[var(--muted)]">Identifier: {account.publicIdentifier}</p>
          {account.maskedApiKey && (
            <p className="break-words text-sm text-[var(--muted)]">
              {account.provider === "DIMEPAY" ? "Client key" : "API key"} on file: {account.maskedApiKey}
            </p>
          )}
          {account.maskedApiSecret && (
            <p className="break-words text-sm text-[var(--muted)]">
              {account.provider === "HANDYPAY" ? "Webhook signing secret" : "Signing secret"} on file: {account.maskedApiSecret}
            </p>
          )}
        </Card>
      )}

      <Card className="mt-6">
        <h2 className="mb-4 text-lg font-medium">{account ? "Update connection" : "Connect a provider"}</h2>
        <form onSubmit={onSubmit} className="flex flex-col gap-4">
          {VISIBLE_PROVIDERS.length > 1 && (
          <Field label="Provider">
            <select
              value={form.provider}
              onChange={(e) => setForm({ ...form, provider: e.target.value as Provider })}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
            >
              {VISIBLE_PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {PROVIDER_LABELS[p]}
                </option>
              ))}
            </select>
          </Field>
          )}
          <Field
            label={isDimePay || isHandyPay ? "Account label (e.g. your business email)" : "Public payment identifier (e.g. your payment link ID)"}
            error={fieldErrors.publicIdentifier}
          >
            <Input
              value={form.publicIdentifier}
              onChange={(e) => setForm({ ...form, publicIdentifier: e.target.value })}
            />
          </Field>
          <Field label={isDimePay ? "Client key" : "API key"} error={fieldErrors.apiKey}>
            <Input
              type="password"
              placeholder={
                account ? "Enter a new key to replace the one on file" : isHandyPay ? "hp_live_… (or hp_test_… to try it out)" : ""
              }
              value={form.apiKey}
              onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
            />
          </Field>
          {isHandyPay && webhookUrl && (
            <div className="rounded-lg bg-[var(--surface)] p-3 text-xs">
              <p className="font-medium">Your HandyPay webhook URL</p>
              <p className="mt-1 break-all font-mono">{webhookUrl}</p>
              <p className="mt-1 text-[var(--muted)]">
                In your HandyPay dashboard, add this as a webhook endpoint for the checkout session events, then paste
                that endpoint&apos;s signing secret below. Orders are marked paid automatically once HandyPay confirms
                payment.
              </p>
            </div>
          )}
          {needsSecret && (
            <Field label={isHandyPay ? "Webhook signing secret" : "Signing secret"} error={fieldErrors.apiSecret}>
              <Input
                type="password"
                placeholder={account?.maskedApiSecret ? "Enter a new secret to replace the one on file" : ""}
                value={form.apiSecret}
                onChange={(e) => setForm({ ...form, apiSecret: e.target.value })}
              />
              <p className="mt-1 text-xs text-[var(--muted)]">
                {isHandyPay
                  ? "Shown once when you create the webhook endpoint in your HandyPay dashboard. Used only to confirm payment notifications really came from HandyPay."
                  : "From your DimePay dashboard's Developer section, alongside your client key. Used only to sign requests — never sent to anyone directly."}
              </p>
            </Field>
          )}
          <div>
            <Button type="submit" disabled={saving}>
              {saving ? "Saving…" : account ? "Update connection" : "Connect"}
            </Button>
          </div>
        </form>
      </Card>
    </main>
  );
}
