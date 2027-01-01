// Shared HTTP security headers and strict CORS allowlist for Oilgate Vacation Rentals Edge Functions.

export type EnvReader = (key: string) => string | undefined;

export const PRODUCTION_ALLOWED_ORIGINS: readonly string[] = [
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
];

export const LOCAL_DEV_ORIGINS: readonly string[] = [
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000',
];

export const API_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
});

function defaultGetEnv(key: string): string | undefined {
  if (typeof Deno !== 'undefined' && typeof Deno.env?.get === 'function') {
    return Deno.env.get(key);
  }
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.[key];
}

export function isLocalCorsAllowed(getEnv?: EnvReader): boolean {
  const reader = getEnv || defaultGetEnv;
  return String(reader('ALLOW_LOCAL_CORS') || '').trim().toLowerCase() === 'true';
}

export function getAllowedOrigins(getEnv?: EnvReader): Set<string> {
  const origins = new Set<string>(PRODUCTION_ALLOWED_ORIGINS);
  if (isLocalCorsAllowed(getEnv)) {
    for (const origin of LOCAL_DEV_ORIGINS) {
      origins.add(origin);
    }
  }
  return origins;
}

export function resolveAllowedOrigin(
  origin: string | null | undefined,
  getEnv?: EnvReader
): string | null {
  if (!origin) return null;
  const trimmed = origin.trim();
  if (!trimmed) return null;
  return getAllowedOrigins(getEnv).has(trimmed) ? trimmed : null;
}

export interface CorsHeaderOptions {
  methods: string;
  headers: string;
  getEnv?: EnvReader;
}

export function buildCorsHeaders(
  origin: string | null | undefined,
  opts: CorsHeaderOptions
): Record<string, string> {
  const allowed = resolveAllowedOrigin(origin, opts.getEnv);
  const out: Record<string, string> = {
    ...API_SECURITY_HEADERS,
    'Access-Control-Allow-Methods': opts.methods,
    'Access-Control-Allow-Headers': opts.headers,
    'Vary': 'Origin',
  };
  if (allowed) {
    out['Access-Control-Allow-Origin'] = allowed;
  }
  return out;
}

export function withApiSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [key, value] of Object.entries(API_SECURITY_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
