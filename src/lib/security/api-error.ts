import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { log } from '@/lib/observability/logger';

export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly userMessage: string,
    options?: ErrorOptions,
  ) {
    super(userMessage, options);
    this.name = 'AppError';
  }
}

type ErrorContext = {
  action: string;
  fallbackMessage: string;
  fallbackStatus?: number;
  uid?: string;
  orgId?: string;
};

function recordError(error: unknown, context: ErrorContext) {
  const requestId = randomUUID();
  const trusted = error instanceof AppError ? error : undefined;
  const status = trusted?.status ?? context.fallbackStatus ?? 500;
  const message = trusted?.userMessage ?? context.fallbackMessage;
  log(status >= 500 ? 'error' : 'warn', message, {
    requestId, action: context.action, uid: context.uid, orgId: context.orgId,
    errorCode: trusted?.code ?? 'UNEXPECTED_ERROR', error,
  });
  return { status, message, requestId };
}

export function toSafeActionError(error: unknown, fallbackMessage: string, action = 'server-action') {
  const result = recordError(error, { action, fallbackMessage });
  return { ok: false as const, error: result.message, requestId: result.requestId };
}

export function actionFailure(error: unknown, fallbackMessage: string, action: string) {
  const result = toSafeActionError(error, fallbackMessage, action);
  return { success: false as const, error: result.error, requestId: result.requestId };
}

export function handleApiError(error: unknown, context: ErrorContext) {
  const result = recordError(error, context);
  return NextResponse.json(
    { ok: false, error: result.message, requestId: result.requestId },
    { status: result.status, headers: { 'X-Request-Id': result.requestId } },
  );
}
