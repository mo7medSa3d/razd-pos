import type { ErpState, StaffUser } from '../types/erp';
import type { ProfitAndLossSummary, TrialBalanceReport } from './erpEngine';

export interface BootstrapResponse {
  state: ErpState;
  trialBalance: TrialBalanceReport;
  summary: ProfitAndLossSummary;
  authRequired?: boolean;
  authenticatedUser?: StaffUser | null;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const GET_RETRY_BACKOFF_MS = 200;
const TIMEOUT_ERROR_MSG = 'انتهت مهلة الاتصال بالخادم. أعد المحاولة.';

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function waitWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchOnce(url: string, options?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, DEFAULT_TIMEOUT_MS);

  const callerSignal = options?.signal;
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  try {
    return await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options?.headers ?? {}) },
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new Error(TIMEOUT_ERROR_MSG);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

export async function apiRequest<T>(url: string, options?: RequestInit): Promise<T> {
  const method = (options?.method ?? 'GET').toUpperCase();
  const canRetry = method === 'GET';
  const callerSignal = options?.signal;

  let res!: Response;
  for (let attempt = 0; attempt < (canRetry ? 2 : 1); attempt++) {
    const hasRetryLeft = canRetry && attempt === 0 && !callerSignal?.aborted;
    try {
      res = await fetchOnce(url, options);
    } catch (err) {
      const isTimeoutMsg = err instanceof Error && err.message === TIMEOUT_ERROR_MSG;
      if (hasRetryLeft && !isAbortError(err) && !isTimeoutMsg) {
        await waitWithAbort(GET_RETRY_BACKOFF_MS, callerSignal);
        continue;
      }
      throw err;
    }

    if (res.status === 503 && hasRetryLeft) {
      await waitWithAbort(GET_RETRY_BACKOFF_MS, callerSignal);
      continue;
    }
    break;
  }

  const rawText = await res.text();
  let data: unknown = undefined;
  let parsedJson = false;

  if (rawText.trim().length > 0) {
    try {
      data = JSON.parse(rawText);
      parsedJson = true;
    } catch {
      parsedJson = false;
    }
  }

  if (!res.ok) {
    const serverError =
      parsedJson && typeof data === 'object' && data !== null && 'error' in data
        ? (data as { error?: unknown }).error
        : undefined;
    if (typeof serverError === 'string' && serverError.trim()) {
      throw new Error(serverError);
    }
    const statusDetail = res.statusText ? `${res.status} ${res.statusText}` : `${res.status}`;
    throw new Error(`تعذر الاتصال بالخادم (${statusDetail}). أعد المحاولة.`);
  }

  if (rawText.trim().length > 0 && !parsedJson) {
    throw new Error('استجابة غير صالحة من الخادم. أعد المحاولة.');
  }

  return (data ?? {}) as T;
}

export function apiGet<T>(url: string, signal?: AbortSignal): Promise<T> {
  return apiRequest<T>(url, { method: 'GET', signal });
}

export function apiPost<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return apiRequest<T>(url, {
    method: 'POST',
    body: body !== undefined ? JSON.stringify(body) : '{}',
    signal,
  });
}
