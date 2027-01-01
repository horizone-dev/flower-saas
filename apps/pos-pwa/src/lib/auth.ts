'use client';

import { createApiClient, type ApiClient, ApiError } from '@flower/api-client';
import { clearCollections, sessionKeyValueStore } from './collection-store';

export { ApiError };

/**
 * POS PWA auth (post-Phase-1 hardening).
 *
 * - The **access token** lives ONLY in this module's memory — never
 *   localStorage / sessionStorage / IndexedDB. A tab reload drops it and is
 *   re-bootstrapped from the refresh cookie.
 * - The **refresh token** is a `Secure; HttpOnly; SameSite=Lax` cookie set by
 *   the API on `/v1/auth/*` (Path-scoped there) and is never readable by JS.
 * - Protected API calls stay Bearer (`Authorization` header). `credentials:
 *   'include'` + `x-auth-transport: cookie` opt the auth calls into the cookie
 *   flow; the header also blocks CSRF on the cookie-authenticated refresh.
 */
// NOTE: Next.js inlines `NEXT_PUBLIC_*` into the BROWSER bundle only for the literal dotted form `process.env.NEXT_PUBLIC_X` — the bracket form
// is left as a runtime lookup that is always undefined in a browser (the till would silently call localhost:3001). An EMPTY value means
// "same origin" (the `/v1` proxy in next.config.ts).
const BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3001';

let accessToken: string | null = null; // in-memory only

export function getAccessToken(): string | null {
  return accessToken;
}
export function setAccessToken(token: string | null): void {
  accessToken = token;
}

function makeClient(authed: boolean): ApiClient {
  return createApiClient({
    baseUrl: BASE_URL,
    credentials: 'include',
    headers: { 'x-auth-transport': 'cookie' },
    getAccessToken: authed ? () => accessToken : () => null,
  });
}

/** Authenticated client (Bearer access token). */
export const posApi = (): ApiClient => makeClient(true);
/** Unauthenticated client — for login and the cookie-based refresh. */
export const anonApi = (): ApiClient => makeClient(false);

/**
 * The outcome of one refresh attempt:
 * - `ok`: a new access token is in memory;
 * - `ended`: the API refused the refresh cookie (missing, expired, revoked or reused), so the session is over;
 * - `unavailable`: the refresh never got an answer (network failure, 5xx). The session may still be fine, so nothing is cleared;
 *   `error` is what to show the cashier instead of signing them out.
 */
export type RefreshOutcome =
  { kind: 'ok' } | { kind: 'ended' } | { kind: 'unavailable'; error: unknown };

/** The Web Locks name every POS tab of this origin uses, so two tabs never rotate the shared refresh cookie at the same time. */
export const REFRESH_LOCK_NAME = 'flower-pos-auth-refresh';

/**
 * The refresh in flight in THIS tab, shared by every caller (single flight). The API's refresh tokens rotate and a reused token revokes the
 * whole token family ("session ended for security reasons"), so two parallel refreshes with the same cookie would sign the cashier out.
 */
let inFlight: Promise<RefreshOutcome> | null = null;

/** Bumped by `signOut`: a refresh that started before the sign-out and finishes after it must not put a token back in memory. */
let sessionGeneration = 0;

/**
 * A 401 normally means the access token was missing, expired or invalid (the API's auth guard answers `UNAUTHENTICATED`): refresh and try again.
 * These 401 codes are instead the API's answer about the request itself and must NOT be replayed: a wrong step-up code (`MFA_FAILED`) would be
 * checked twice and burn a refresh rotation, and the auth endpoints' own refusals (`LOGIN_FAILED`, `REFRESH_*`) cannot be fixed by refreshing.
 */
export function isTokenExpiry(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 401) return false;
  const c = err.code;
  return !(c === 'LOGIN_FAILED' || c.startsWith('MFA_') || c.startsWith('REFRESH_'));
}

/** The API's answers about the refresh cookie itself: 400 REFRESH_MISSING, 401 REFRESH_INVALID / REFRESH_REUSED, 403 CSRF_BLOCKED. */
function refreshRefused(err: unknown): boolean {
  return (
    err instanceof ApiError && (err.status === 400 || err.status === 401 || err.status === 403)
  );
}

/** Run `fn` while holding the cross-tab refresh lock, where the browser has the Web Locks API (every supported browser); otherwise just run it. */
function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (locks && typeof locks.request === 'function') {
    // the DOM typing nests the callback's promise (`Promise<Promise<T>>`); at runtime it is already flat, `.then` unwraps the type
    return locks.request(REFRESH_LOCK_NAME, { mode: 'exclusive' }, fn).then((r) => r);
  }
  return fn();
}

/** `generation`: the sign-out generation when the refresh was REQUESTED (it may wait for another tab's lock before it runs) */
async function refreshOnce(generation: number): Promise<RefreshOutcome> {
  try {
    // Inside the lock the cookie is whatever the LAST refresh (in any tab) left behind, so this rotates an unused token.
    const res = await anonApi().refresh();
    if (generation !== sessionGeneration) return { kind: 'ended' }; // signed out meanwhile: drop the token
    if (res.status === 'ok' && res.accessToken) {
      accessToken = res.accessToken;
      return { kind: 'ok' };
    }
    accessToken = null;
    return { kind: 'ended' };
  } catch (err) {
    if (refreshRefused(err)) {
      if (generation === sessionGeneration) accessToken = null;
      return { kind: 'ended' };
    }
    // No usable answer (network failure, 5xx, a gateway's 408 / 429): keep whatever token we have and let the caller report the failure.
    return { kind: 'unavailable', error: err };
  }
}

/**
 * Refresh the in-memory access token from the HttpOnly cookie. Concurrent callers in the same tab share ONE request, and tabs take turns
 * through the Web Locks API, so the rotating refresh cookie is never presented twice.
 */
export function refreshSession(): Promise<RefreshOutcome> {
  if (!inFlight) {
    const generation = sessionGeneration;
    inFlight = withRefreshLock(() => refreshOnce(generation)).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

/** Exchange the HttpOnly refresh cookie for a fresh in-memory access token.
 *  Returns false when there is no valid cookie (i.e. not signed in) or the API could not be reached. */
export async function bootstrapSession(): Promise<boolean> {
  return (await refreshSession()).kind === 'ok';
}

/** End the session: revoke server-side (session + refresh family) + clear the
 *  refresh cookie + drop the in-memory access token. Bootstraps a token first
 *  if the in-memory one is gone, so "sign out" always reaches the server. */
export async function signOut(): Promise<void> {
  try {
    if (!accessToken) await bootstrapSession();
    if (accessToken) {
      try {
        await posApi().logout();
      } catch (err) {
        // an expired in-memory token: refresh once (shared with any refresh in flight) so the revoke still reaches the server
        if (!isTokenExpiry(err)) throw err;
        if ((await refreshSession()).kind === 'ok') await posApi().logout();
      }
    }
  } catch {
    /* best effort — the cookie also expires on its own */
  }
  sessionGeneration += 1;
  accessToken = null;
  // the collection receipts kept for reprinting belong to the session that made them
  clearCollections(sessionKeyValueStore());
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : 'Unexpected error';
}
