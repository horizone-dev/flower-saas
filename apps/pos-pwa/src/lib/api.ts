'use client';

import type { ApiClient } from '@flower/api-client';
import { ApiError, getAccessToken, isTokenExpiry, posApi, refreshSession } from './auth';

/**
 * Run an authenticated API call. If the short-lived access token has expired (401 — the request did NOT execute), refresh it once from the
 * HttpOnly cookie and run the call again. Nothing else is retried here: a network failure or a 5xx is NEVER blindly replayed (the caller decides,
 * using the idempotency keys it owns).
 *
 * Several calls that expire together share ONE refresh (see `refreshSession`). A call that failed with a token another call has already
 * replaced just retries with the new one. If the refresh could not reach the API, the network error is thrown instead of the 401, so the
 * screen reports a connection problem rather than signing the cashier out. Only a refused refresh (the session really ended) or a second 401
 * leaves the original 401 for the caller to sign out on.
 */
export async function authed<T>(fn: (api: ApiClient) => Promise<T>): Promise<T> {
  const tokenUsed = getAccessToken();
  try {
    return await fn(posApi());
  } catch (err) {
    if (!isTokenExpiry(err)) throw err; // only an expired / missing access token is refreshed (never MFA_FAILED etc.)
    const current = getAccessToken();
    if (current !== null && current !== tokenUsed) return fn(posApi()); // already refreshed by another call
    const outcome = await refreshSession();
    if (outcome.kind === 'ok') return fn(posApi());
    if (outcome.kind === 'unavailable') throw outcome.error;
    throw err;
  }
}

/** a fresh random id for an Idempotency-Key */
export function newKey(): string {
  return globalThis.crypto.randomUUID();
}

/** the HTTP status + code behind any thrown value (0 / NETWORK for a failure that never reached the server) */
export function describeError(err: unknown): { status: number; code: string; message: string } {
  if (err instanceof ApiError) return { status: err.status, code: err.code, message: err.message };
  return {
    status: 0,
    code: 'NETWORK',
    message: err instanceof Error ? err.message : 'Unexpected error',
  };
}
