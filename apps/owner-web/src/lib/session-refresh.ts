import { createHash } from 'node:crypto';
import { ApiError, type LoginResponse } from '@flower/api-client';

/**
 * Server-side session refresh for Owner Web (C-2). The API's access token lives 10 minutes (`AUTH_ACCESS_TOKEN_TTL_SECONDS`); the refresh token
 * rotates on every use and a reused one revokes the whole family. So:
 *
 * - refresh only when the access token is missing or about to expire (`accessTokenNeedsRefresh` reads `exp` ONLY to decide timing — it never
 *   decides who the owner is; the API verifies every token and keeps every expiry and revocation rule);
 * - concurrent requests carrying the same refresh cookie share ONE refresh (single flight) — several tabs, or one page's parallel requests;
 * - for a short grace window after a rotation, a request from the SAME browser that still carries the OLD cookies (sent before the browser
 *   stored the new ones) gets the same new tokens instead of presenting the spent token and triggering the API's reuse revocation.
 *
 * Both the single flight and the grace window are keyed by a hash of the refresh token TOGETHER WITH the access cookie sent beside it. A
 * request from the same browser carries both; someone holding only a copied refresh token does not, so their request goes to the API, whose
 * reuse detection revokes the family and records the REFRESH_REUSE event exactly as before. A request with NO access cookie shares nothing
 * (neither an in-flight rotation nor the grace window) and always goes to the API itself. Someone holding BOTH copied cookies can still use
 * the grace window, so it is kept short. Only a successful rotation is kept for it; a refused one is not cached, and an entry still in flight
 * is never evicted.
 *
 * The state is per server process. Owner Web runs as one Next.js server (`output: 'standalone'`); several instances behind a load balancer
 * would need sticky sessions or a shared store for the same guarantee. The timing reads `exp` against this host's clock, so the Owner Web and
 * API hosts must keep their clocks in sync (NTP): a host more than `REFRESH_SKEW_SECONDS` behind would not refresh in time.
 */

/** refresh when the token has this many seconds left or fewer, so a request never starts with a token that expires on the way */
export const REFRESH_SKEW_SECONDS = 60;
/**
 * How long a finished rotation is reused for a request from the same browser that still carries the old cookies (a parallel request, or one
 * that left before the page response stored the new cookies). Kept SHORT on purpose: during it, anyone replaying both copied cookies is
 * handed the new tokens instead of reaching the API's reuse detection. The cost: a request that still carries the old cookies after this
 * window (a page response slower than this, or a lost one) presents the spent token and the API revokes the family (sign in again).
 */
export const ROTATION_GRACE_MS = 10_000;
const MAX_ENTRIES = 10_000;

export type SessionRefreshResult =
  | { kind: 'ok'; accessToken: string; refreshToken: string }
  /** the API refused the refresh token (missing, expired, revoked or reused): the session is over */
  | { kind: 'ended' }
  /** no usable answer (network failure, 5xx, 408 / 429 from a gateway or limiter): the session may be fine, so nothing is changed */
  | { kind: 'unavailable' };

/** true when `token` is missing, malformed, has no numeric `exp`, or expires within `REFRESH_SKEW_SECONDS` of `nowSeconds` */
export function accessTokenNeedsRefresh(token: string | undefined, nowSeconds: number): boolean {
  if (!token) return true;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return true;
  let exp: unknown;
  try {
    exp = (JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown })
      ?.exp;
  } catch {
    return true;
  }
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return true;
  return exp - nowSeconds <= REFRESH_SKEW_SECONDS;
}

/** the API's answers about the refresh token itself: 400 REFRESH_MISSING / VALIDATION, 401 REFRESH_INVALID / REFRESH_REUSED, 403 CSRF_BLOCKED */
export function refreshRefused(err: unknown): boolean {
  return (
    err instanceof ApiError && (err.status === 400 || err.status === 401 || err.status === 403)
  );
}

interface Entry {
  promise: Promise<SessionRefreshResult>;
  /** set once a successful rotation settled: the entry is reused until then (ms, from `now()`); unset while in flight */
  expiresAt?: number;
}

/**
 * Where a result came from:
 * - `rotated`: this request made the API call;
 * - `joined`: it shared a call still in flight (another tab, or a parallel request of the same page);
 * - `grace`: it was handed a FINISHED rotation inside the grace window — so its browser still sent the old cookies after the new ones were
 *   issued (a straggler, or a browser that did not store them);
 * - `unshared`: no access cookie was sent, so nothing was shared and the request made its own API call.
 */
export type RefreshSource = 'rotated' | 'joined' | 'grace' | 'unshared';

export interface SessionRefresher {
  /** `boundTo`: the access cookie sent with the refresh cookie (or '' when there is none) — part of the cache key */
  (refreshToken: string, boundTo?: string): Promise<SessionRefreshResult>;
  /** the same call (same single flight, same grace window), also saying where the result came from */
  withSource(
    refreshToken: string,
    boundTo?: string,
  ): Promise<{ result: SessionRefreshResult; source: RefreshSource }>;
  /** test hook: the cache keys (hashes), to prove the raw token is never stored */
  __keysForTest(): string[];
}

export function createSessionRefresher(opts: {
  refresh: (
    refreshToken: string,
  ) => Promise<Pick<LoginResponse, 'status' | 'accessToken' | 'refreshToken'>>;
  now?: () => number;
  graceMs?: number;
  maxEntries?: number;
}): SessionRefresher {
  const now = opts.now ?? Date.now;
  const graceMs = opts.graceMs ?? ROTATION_GRACE_MS;
  const maxEntries = opts.maxEntries ?? MAX_ENTRIES;
  const entries = new Map<string, Entry>();

  async function attempt(refreshToken: string): Promise<SessionRefreshResult> {
    try {
      const res = await opts.refresh(refreshToken);
      if (res.status === 'ok' && res.accessToken && res.refreshToken) {
        return { kind: 'ok', accessToken: res.accessToken, refreshToken: res.refreshToken };
      }
      // the old refresh token may already be spent: never send it again
      return { kind: 'ended' };
    } catch (err) {
      return refreshRefused(err) ? { kind: 'ended' } : { kind: 'unavailable' };
    }
  }

  function lookup(
    refreshToken: string,
    boundTo: string,
  ): { promise: Promise<SessionRefreshResult>; source: RefreshSource } {
    // nothing to bind to: no sharing at all, so a copied refresh token alone can never join another request's rotation
    if (boundTo === '') return { promise: attempt(refreshToken), source: 'unshared' };
    const t = now();
    for (const [k, e] of entries)
      if (e.expiresAt !== undefined && e.expiresAt <= t) entries.delete(k);
    const key = createHash('sha256')
      .update(refreshToken)
      .update('\u0000')
      .update(boundTo)
      .digest('hex');
    const hit = entries.get(key);
    // only a successful rotation is ever given an `expiresAt` (a refused one is deleted), so a settled hit is a grace-window reuse
    if (hit)
      return { promise: hit.promise, source: hit.expiresAt === undefined ? 'joined' : 'grace' };

    const entry: Entry = { promise: attempt(refreshToken) };
    entries.set(key, entry);
    // over the bound: drop the oldest SETTLED entries only — evicting one in flight would let a sibling request present the same token again
    if (entries.size > maxEntries) {
      for (const [k, e] of entries) {
        if (entries.size <= maxEntries) break;
        if (e.expiresAt !== undefined) entries.delete(k);
      }
    }
    void entry.promise.then((r) => {
      if (entries.get(key) !== entry) return;
      if (r.kind !== 'ok' || graceMs <= 0) entries.delete(key);
      else entry.expiresAt = now() + graceMs;
    });
    return { promise: entry.promise, source: 'rotated' };
  }

  const refresher = ((refreshToken: string, boundTo = '') =>
    lookup(refreshToken, boundTo).promise) as SessionRefresher;
  refresher.withSource = async (refreshToken: string, boundTo = '') => {
    const { promise, source } = lookup(refreshToken, boundTo);
    return { result: await promise, source };
  };
  refresher.__keysForTest = () => [...entries.keys()];
  return refresher;
}
