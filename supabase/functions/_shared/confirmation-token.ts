// Shared HMAC-SHA256 signed confirmation token helper for anonymous guest checkout.
// Works in both Deno (Supabase Edge Functions) and Node 22+ (unit tests).

const DEFAULT_TTL_SECONDS = 24 * 60 * 60; // 24 hours

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(input: string): Uint8Array | null {
  try {
    const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function signBytes(secret: string, message: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return new Uint8Array(sig);
}

export async function signConfirmationToken(
  bookingRef: string,
  secret: string,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
  nowMs: number = Date.now()
): Promise<string | null> {
  const cleanRef = String(bookingRef || '').trim();
  const cleanSecret = String(secret || '').trim();
  if (!cleanRef || !cleanSecret) return null;
  const payload = {
    bookingRef: cleanRef,
    exp: Math.floor(nowMs / 1000) + Math.max(60, Math.floor(ttlSeconds))
  };
  const enc = new TextEncoder();
  const payloadB64 = toBase64Url(enc.encode(JSON.stringify(payload)));
  const sigBytes = await signBytes(cleanSecret, payloadB64);
  const sigB64 = toBase64Url(sigBytes);
  return `${payloadB64}.${sigB64}`;
}

export async function verifyConfirmationToken(
  token: string | null | undefined,
  expectedBookingRef: string | null,
  secret: string,
  nowMs: number = Date.now()
): Promise<{ valid: boolean; bookingRef?: string }> {
  const raw = String(token || '').trim();
  const cleanSecret = String(secret || '').trim();
  if (!raw || !cleanSecret) return { valid: false };
  const parts = raw.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { valid: false };

  const [payloadB64, sigB64] = parts;
  const providedSig = fromBase64Url(sigB64);
  if (!providedSig) return { valid: false };

  const expectedSig = await signBytes(cleanSecret, payloadB64);
  if (!timingSafeEqualBytes(providedSig, expectedSig)) {
    return { valid: false };
  }

  const payloadBytes = fromBase64Url(payloadB64);
  if (!payloadBytes) return { valid: false };

  let parsed: { bookingRef?: unknown; exp?: unknown };
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return { valid: false };
  }

  const tokenRef = String(parsed?.bookingRef || '').trim();
  const exp = Number(parsed?.exp || 0);
  if (!tokenRef || !Number.isFinite(exp) || exp <= Math.floor(nowMs / 1000)) {
    return { valid: false };
  }

  const cleanExpected = String(expectedBookingRef || '').trim();
  if (cleanExpected && tokenRef !== cleanExpected) {
    return { valid: false };
  }

  return { valid: true, bookingRef: tokenRef };
}
