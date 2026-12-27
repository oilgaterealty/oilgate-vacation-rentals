// Shared safe logging, sanitized HTTP error responses, and PII-free DB error codes.
// Never emits raw provider/DB bodies, exception messages, emails, names, phones, or tokens.

const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:/\-]{1,120}$/;

function sanitizeField(val: unknown, fallback: string): string {
  if (val === null || val === undefined) return fallback;
  const s = String(val).trim();
  if (!s) return fallback;
  if (SAFE_TOKEN_RE.test(s) && !s.includes('@')) return s;
  return fallback;
}

export function safeCorrelationId(prefix = 'err'): string {
  const cleanPrefix = sanitizeField(prefix, 'err').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'err';
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : Math.random().toString(36).slice(2, 14).padEnd(12, '0');
  return `${cleanPrefix}_${rand}`;
}

export function safeDbErrorCode(code: string, httpStatus?: number | null): string {
  const base = sanitizeField(code, 'internal_error')
    .toLowerCase()
    .replace(/[^a-z0-9_:-]/g, '_')
    .slice(0, 64) || 'internal_error';
  if (typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) {
    return `${base}_http_${httpStatus}`;
  }
  return base;
}

export interface SafeLogEntry {
  op: string;
  code: string;
  status?: number | null;
  id?: string | null;
}

export function safeLog(
  level: 'log' | 'warn' | 'error',
  entry: SafeLogEntry
): void {
  const payload: Record<string, string | number> = {
    op: sanitizeField(entry.op, 'unknown_op'),
    code: safeDbErrorCode(entry.code)
  };
  if (typeof entry.status === 'number' && Number.isInteger(entry.status) && entry.status >= 100 && entry.status <= 599) {
    payload.status = entry.status;
  }
  if (entry.id) {
    const cleanId = sanitizeField(entry.id, '');
    if (cleanId) payload.id = cleanId;
  }
  console[level](JSON.stringify(payload));
}

export function safeErrorPayload(
  code: string,
  message: string,
  correlationId?: string | null
): Record<string, string> {
  const out: Record<string, string> = {
    code: safeDbErrorCode(code),
    error: message
  };
  if (correlationId) {
    const cleanId = sanitizeField(correlationId, '');
    if (cleanId) out.id = cleanId;
  }
  return out;
}

export class SafeOperationError extends Error {
  readonly code: string;
  readonly status: number;
  readonly op: string;
  readonly correlationId: string;

  constructor(op: string, code: string, status = 500, correlationId?: string) {
    const cid = correlationId || safeCorrelationId(op);
    const safeCode = safeDbErrorCode(code, status >= 400 ? undefined : null);
    super(`${sanitizeField(op, 'op')}:${safeCode}`);
    this.name = 'SafeOperationError';
    this.op = sanitizeField(op, 'op');
    this.code = safeCode;
    this.status = status;
    this.correlationId = cid;
  }
}

export function assertDbOkSafe(res: Response, op: string): void {
  if (res.ok) return;
  const status = res.status || 500;
  const code = status === 409 ? 'db_conflict' : status === 400 ? 'db_invalid' : 'db_unavailable';
  safeLog('error', { op, status, code });
  throw new SafeOperationError(op, safeDbErrorCode(code, status), status >= 500 ? status : status);
}
