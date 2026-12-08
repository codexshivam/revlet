import { createHash, randomUUID } from 'node:crypto';

type Level = 'info' | 'warn' | 'error';
type Fields = {
  requestId?: string;
  action: string;
  uid?: string;
  orgId?: string;
  durationMs?: number;
  errorCode?: string;
  error?: unknown;
  details?: Record<string, unknown>;
};

const sensitiveKey = /password|passphrase|token|secret|authorization|cookie|private.?key|credential|email/i;
const safeCode = /^[A-Za-z][A-Za-z0-9_./-]{0,79}$/;

export function hashIdentifier(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.slice(0, 512)
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[redacted-email]')
      .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
      .replace(/\b(password|token|secret|authorization|cookie|private.?key)\s*[:=]\s*\S+/gi, '$1=[redacted]');
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 20).map(item => redact(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 30).map(([key, field]) => [
      key, sensitiveKey.test(key) ? '[redacted]' : redact(field, depth + 1),
    ]));
  }
  return undefined;
}

function describeError(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error)) return error === undefined ? undefined : { type: typeof error };
  const code = 'code' in error && typeof error.code === 'string' && safeCode.test(error.code) ? error.code : undefined;
  // Upstream exception messages can embed credentials or full response bodies.
  const frames = error.stack?.split('\n').filter(line => /^\s+at /.test(line)).slice(0, 8)
    .map(line => line.replace(process.cwd() + '/', '').trim());
  return {
    type: safeCode.test(error.name) ? error.name : 'Error',
    code,
    frames: redact(frames),
    ...(depth < 2 && error.cause !== undefined ? { cause: describeError(error.cause, depth + 1) } : {}),
  };
}

export function formatLog(level: Level, message: string, fields: Fields): string {
  return JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    service: 'revlet-platform',
    env: process.env.NODE_ENV || 'development',
    requestId: fields.requestId || randomUUID(),
    action: fields.action,
    uidHash: fields.uid ? hashIdentifier(fields.uid) : undefined,
    orgIdHash: fields.orgId ? hashIdentifier(fields.orgId) : undefined,
    durationMs: fields.durationMs,
    errorCode: fields.errorCode,
    message: redact(message),
    error: describeError(fields.error),
    details: redact(fields.details),
  });
}

export function log(level: Level, message: string, fields: Fields): void {
  const line = formatLog(level, message, fields);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}
