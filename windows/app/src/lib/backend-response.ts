export class BackendRequestError extends Error {
  readonly errorCode?: string;
  readonly retryAt?: number | null;
  readonly partial?: boolean;
  readonly failures?: unknown[];
  readonly payload?: Record<string, unknown>;

  constructor(
    message: string,
    options?: {
      errorCode?: string;
      retryAt?: number | null;
      partial?: boolean;
      failures?: unknown[];
      payload?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = 'BackendRequestError';
    this.errorCode = options?.errorCode;
    this.retryAt = options?.retryAt;
    this.partial = options?.partial;
    this.failures = options?.failures;
    this.payload = options?.payload;
  }
}

export function isBackendRequestError(err: unknown): err is BackendRequestError {
  return err instanceof BackendRequestError;
}

export function unwrapBackendResponse<T = Record<string, unknown>>(res: T): T {
  if (!res || typeof res !== 'object' || Array.isArray(res)) {
    throw new BackendRequestError('Invalid backend response');
  }
  const rec = res as Record<string, unknown>;
  if (rec.ok !== true) {
    const message =
      (typeof rec.error === 'string' && rec.error.trim()) ||
      (typeof rec.message === 'string' && rec.message.trim()) ||
      'Backend request failed';
    const errorCode = typeof rec.errorCode === 'string' && rec.errorCode.trim() ? rec.errorCode.trim() : undefined;
    const retryAt =
      typeof rec.retryAt === 'number' && Number.isFinite(rec.retryAt)
        ? rec.retryAt
        : rec.retryAt === null
          ? null
          : undefined;
    const partial = typeof rec.partial === 'boolean' ? rec.partial : undefined;
    const failures = Array.isArray(rec.failures) ? rec.failures : undefined;
    throw new BackendRequestError(message, {
      errorCode,
      retryAt,
      partial,
      failures,
      payload: rec,
    });
  }
  return res;
}
