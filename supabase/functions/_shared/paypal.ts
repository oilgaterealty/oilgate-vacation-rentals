// Shared PayPal OAuth2 & Payments v2 Capture Refund helpers for Supabase Edge Functions

export interface PayPalRefundResult {
  ok: boolean;
  status: number;
  refundId?: string;
  refundStatus?: string;
  error?: string;
  raw?: Record<string, unknown>;
}

export function isPayPalDepositRow(row: {
  payment_method_type?: string | null;
  paypal_capture_id?: string | null;
}): boolean {
  const method = String(row.payment_method_type || '').trim().toLowerCase();
  if (method === 'paypal' || method === 'venmo') return true;
  return Boolean(String(row.paypal_capture_id || '').trim());
}

export async function getPayPalAccessToken(
  clientId: string,
  clientSecret: string,
  apiBase: string
): Promise<string | null> {
  if (!clientId || !clientSecret) return null;
  const basic = btoa(`${clientId}:${clientSecret}`);
  const res = await fetch(`${apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials'
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.access_token ? String(data.access_token) : null;
}

export async function refundPayPalCapture(params: {
  apiBase: string;
  accessToken: string;
  captureId: string;
  amountCents: number;
  requestId: string;
  noteToPayer?: string;
}): Promise<PayPalRefundResult> {
  const { apiBase, accessToken, captureId, amountCents, requestId, noteToPayer } = params;
  const payload: Record<string, unknown> = {
    amount: {
      value: (amountCents / 100).toFixed(2),
      currency_code: 'USD'
    }
  };
  if (noteToPayer) {
    payload.note_to_payer = noteToPayer.slice(0, 255);
  }

  const res = await fetch(`${apiBase}/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'PayPal-Request-Id': requestId
    },
    body: JSON.stringify(payload)
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const refundId = typeof data?.id === 'string' ? data.id.trim() : '';
  if (!res.ok || !refundId) {
    const details = Array.isArray(data?.details) ? data.details : [];
    const firstDetail = details[0] as Record<string, unknown> | undefined;
    const msg = String(
      firstDetail?.description ||
      data?.message ||
      data?.error_description ||
      `PayPal refund failed (HTTP ${res.status}).`
    ).slice(0, 500);
    return {
      ok: false,
      status: res.status,
      error: msg,
      raw: data
    };
  }

  return {
    ok: true,
    status: res.status,
    refundId,
    refundStatus: typeof data?.status === 'string' ? data.status : 'COMPLETED',
    raw: data
  };
}
