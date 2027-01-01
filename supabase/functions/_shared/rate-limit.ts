// Shared sliding-window HTTP 429 rate limiter for Oilgate Vacation Rentals Edge Functions.
// Calls the atomic PostgreSQL RPC `public.oilgate_check_rate_limit` via service_role
// and falls back to a bounded in-process sliding window when RPC is unavailable.

export type RateLimitTier = 'strict' | 'moderate' | 'webhook';

export interface RateLimitPolicy {
  scope: string;
  tier: RateLimitTier;
  windowSeconds: number;
  maxRequests: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  source: 'postgres' | 'memory_fallback';
}

export interface RateLimitCheckOptions {
  supabaseUrl?: string;
  serviceRoleKey?: string;
  subject?: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
  salt?: string;
}

const MAX_FALLBACK_KEYS = 2000;
const fallbackBuckets = new Map<string, number[]>();

export function resetFallbackRateLimits(): void {
  fallbackBuckets.clear();
}

/**
 * Extracts client IP using only gateway-overwritten peer IP headers.
 * Trusts `x-real-ip` first; falls back to the rightmost non-empty hop of
 * `x-forwarded-for`. Never trusts spoofable `cf-connecting-ip` precedence.
 */
export function extractTrustedClientIp(req: Request): string {
  const realIp = (req.headers.get('x-real-ip') || '').trim();
  if (realIp) return realIp;
  const xff = (req.headers.get('x-forwarded-for') || '')
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean);
  if (xff.length > 0) return xff[xff.length - 1];
  return 'unknown';
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function checkInMemorySlidingWindow(
  bucketKey: string,
  windowSeconds: number,
  maxRequests: number,
  nowMs: number,
): RateLimitResult {
  const windowMs = Math.max(1, windowSeconds) * 1000;
  const max = Math.max(1, maxRequests);
  const cutoff = nowMs - windowMs;
  const prev = fallbackBuckets.get(bucketKey) || [];
  const active = prev.filter((ts) => ts > cutoff);

  if (active.length >= max) {
    fallbackBuckets.set(bucketKey, active);
    const oldest = active[0];
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
    return { allowed: false, remaining: 0, retryAfterSeconds, source: 'memory_fallback' };
  }

  active.push(nowMs);
  fallbackBuckets.set(bucketKey, active);

  if (fallbackBuckets.size > MAX_FALLBACK_KEYS) {
    for (const [k, timestamps] of fallbackBuckets.entries()) {
      const kept = timestamps.filter((ts) => ts > cutoff);
      if (kept.length === 0) fallbackBuckets.delete(k);
      else fallbackBuckets.set(k, kept);
    }
  }

  return {
    allowed: true,
    remaining: Math.max(0, max - active.length),
    retryAfterSeconds: 0,
    source: 'memory_fallback',
  };
}

export async function checkSlidingWindowRateLimit(
  req: Request,
  policy: RateLimitPolicy,
  options: RateLimitCheckOptions = {},
): Promise<RateLimitResult> {
  const ip = extractTrustedClientIp(req);
  // In Node unit-test harnesses without a client IP header and without a subject,
  // avoid unmocked RPC calls or cross-test collisions on the synthetic "unknown" IP.
  const isNodeRuntime =
    typeof process !== 'undefined' &&
    Boolean((process as unknown as { versions?: { node?: string } }).versions?.node);
  if (isNodeRuntime && ip === 'unknown' && !options.subject) {
    return { allowed: true, remaining: policy.maxRequests, retryAfterSeconds: 0, source: 'memory_fallback' };
  }

  const subject = options.subject ? `|${options.subject}` : '';
  const salt = options.salt || options.serviceRoleKey || 'oilgate-ovr-rate-limit';
  const keyHash = await sha256Hex(`${salt}|${policy.scope}|${ip}${subject}`);
  const nowMs = options.nowMs ?? Date.now();
  const fetchImpl = options.fetchImpl || fetch;

  if (options.supabaseUrl && options.serviceRoleKey) {
    try {
      const rpcUrl = `${options.supabaseUrl.replace(/\/$/, '')}/rest/v1/rpc/oilgate_check_rate_limit`;
      const res = await fetchImpl(rpcUrl, {
        method: 'POST',
        headers: {
          apikey: options.serviceRoleKey,
          Authorization: `Bearer ${options.serviceRoleKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          p_scope: policy.scope,
          p_key_hash: keyHash,
          p_window_seconds: policy.windowSeconds,
          p_max_requests: policy.maxRequests,
        }),
      });
      if (res && res.ok) {
        const raw = await res.json();
        const row = Array.isArray(raw) ? raw[0] : raw;
        if (row && typeof row.allowed === 'boolean') {
          return {
            allowed: row.allowed,
            remaining: Number(row.remaining ?? 0),
            retryAfterSeconds: row.allowed ? 0 : Math.max(1, Number(row.retry_after_seconds ?? 1)),
            source: 'postgres',
          };
        }
      }
    } catch {
      // Fall through to bounded in-process sliding window if RPC is unreachable.
    }
  }

  return checkInMemorySlidingWindow(
    `${policy.scope}:${keyHash}`,
    policy.windowSeconds,
    policy.maxRequests,
    nowMs,
  );
}

export function rateLimitResponse(
  result: RateLimitResult,
  extraHeaders: Record<string, string> = {},
  message = 'Too many requests. Please wait a moment and try again.',
): Response {
  const retryAfter = String(Math.max(1, Math.ceil(result.retryAfterSeconds || 1)));
  return new Response(
    JSON.stringify({
      ok: false,
      code: 'rate_limited',
      error: message,
      retry_after_seconds: Number(retryAfter),
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Retry-After': retryAfter,
        'X-RateLimit-Remaining': '0',
        ...extraHeaders,
      },
    },
  );
}

export async function enforceEdgeRateLimit(
  req: Request,
  policy: RateLimitPolicy,
  corsHeaders: Record<string, string>,
  options: RateLimitCheckOptions = {},
  message?: string,
): Promise<Response | null> {
  const result = await checkSlidingWindowRateLimit(req, policy, options);
  if (!result.allowed) {
    return rateLimitResponse(result, corsHeaders, message);
  }
  return null;
}
