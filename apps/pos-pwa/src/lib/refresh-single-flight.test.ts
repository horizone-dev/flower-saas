import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * C-1: concurrent access-token expiry must not sign the cashier out.
 *
 * The fake API below behaves like the real one where it matters (apps/api refresh-token.store.ts `rotate`): a refresh token can be used ONCE;
 * presenting a used one revokes the whole family and answers 401 REFRESH_REUSED. The "browser cookie jar" is read when a request is SENT, like
 * a real browser, and updated only when a refresh RESPONSE arrives. So parallel refreshes from the old code would send the same cookie twice
 * and lose the session; with single flight they cannot.
 */

const BASE = 'http://localhost:3001';

interface FakeApi {
  /** the refresh cookie the browser currently holds (null = no cookie / cleared) */
  jar: string | null;
  /** refresh tokens the server still accepts, and the ones already used */
  valid: Set<string>;
  used: Set<string>;
  /** access tokens the server accepts */
  access: Set<string>;
  refreshCalls: number;
  revokedFamily: boolean;
  /** delay (ms) for the refresh response, so concurrent callers overlap */
  refreshDelay: number;
  /** delay (ms) for a protected read's response */
  readDelay: number;
  /** make the next refresh fail without an HTTP answer */
  refreshNetworkFailure: boolean;
  /** make the next refresh answer 503 */
  refreshServerError: boolean;
  /** make the next refresh answer this status with a non-API body (a gateway / limiter in front of the API) */
  refreshGatewayStatus: number | null;
  /** decide the refresh outcome from the state when the request ARRIVES (as a real server does), not after the delay */
  decideAtArrival: boolean;
  /** successful sign-outs (each revokes the family) */
  logouts: number;
  seq: number;
}

let api: FakeApi;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const path = url.slice(BASE.length);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  if (path === '/v1/auth/refresh') {
    api.refreshCalls += 1;
    const sent = api.jar; // the cookie as it was when the browser SENT the request
    if (api.decideAtArrival && sent && api.valid.has(sent)) {
      api.valid.delete(sent);
      api.used.add(sent);
      api.seq += 1;
      const r = `refresh-${api.seq}`;
      const a = `access-${api.seq}`;
      api.valid.add(r);
      api.access.add(a);
      await sleep(api.refreshDelay);
      api.jar = r;
      return json({ status: 'ok', accessToken: a, expiresIn: 600 });
    }
    await sleep(api.refreshDelay);
    if (api.refreshGatewayStatus !== null) {
      const status = api.refreshGatewayStatus;
      api.refreshGatewayStatus = null;
      return new Response('<html>busy</html>', {
        status,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (api.refreshNetworkFailure) {
      api.refreshNetworkFailure = false;
      throw new TypeError('Failed to fetch');
    }
    if (api.refreshServerError) {
      api.refreshServerError = false;
      return json({ error: { code: 'INTERNAL_ERROR', message: 'down' } }, 503);
    }
    if (!sent)
      return json({ error: { code: 'REFRESH_MISSING', message: 'no refresh token' } }, 400);
    if (api.used.has(sent)) {
      // reuse detected: revoke the whole family (every refresh token AND the sessions behind the access tokens)
      api.revokedFamily = true;
      api.valid.clear();
      api.access.clear();
      api.jar = null;
      return json(
        { error: { code: 'REFRESH_REUSED', message: 'session ended for security reasons' } },
        401,
      );
    }
    if (!api.valid.has(sent)) {
      return json(
        { error: { code: 'REFRESH_INVALID', message: 'refresh token invalid or expired' } },
        401,
      );
    }
    api.valid.delete(sent);
    api.used.add(sent);
    api.seq += 1;
    const nextRefresh = `refresh-${api.seq}`;
    const nextAccess = `access-${api.seq}`;
    api.valid.add(nextRefresh);
    api.access.add(nextAccess);
    api.jar = nextRefresh; // Set-Cookie arrives with the response
    return json({ status: 'ok', accessToken: nextAccess, expiresIn: 600 });
  }
  if (path === '/v1/auth/logout') {
    const b = (headers['authorization'] ?? '').replace(/^Bearer /, '');
    if (!api.access.has(b)) {
      return json({ error: { code: 'UNAUTHENTICATED', message: 'invalid or expired token' } }, 401);
    }
    api.logouts += 1;
    api.valid.clear(); // the session and its refresh family are revoked
    api.access.clear();
    api.jar = null; // the refresh cookie is cleared
    return json({ status: 'ok' });
  }
  if (path === '/v1/auth/step-up') {
    return json({ error: { code: 'MFA_FAILED', message: 'invalid verification code' } }, 401);
  }
  // any protected read: the token is checked as SENT, the answer arrives after readDelay
  const bearer = (headers['authorization'] ?? headers['Authorization'] ?? '').replace(
    /^Bearer /,
    '',
  );
  const accepted = api.access.has(bearer);
  await sleep(api.readDelay);
  if (!accepted) {
    return json({ error: { code: 'UNAUTHENTICATED', message: 'invalid or expired token' } }, 401);
  }
  return json({ path, token: bearer });
}
const fetchMock = vi.fn(fakeFetch);

async function load() {
  vi.resetModules();
  const auth = await import('./auth.js');
  const apiMod = await import('./api.js');
  return { auth, authed: apiMod.authed };
}

/** a signed-in tab whose access token has just expired (the server no longer accepts it) */
function expiredSession(): void {
  api = {
    jar: 'refresh-0',
    valid: new Set(['refresh-0']),
    used: new Set(),
    access: new Set(),
    refreshCalls: 0,
    revokedFamily: false,
    refreshDelay: 20,
    readDelay: 0,
    refreshNetworkFailure: false,
    refreshServerError: false,
    refreshGatewayStatus: null,
    decideAtArrival: false,
    logouts: 0,
    seq: 0,
  };
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('localStorage', undefined);
  vi.stubGlobal('sessionStorage', undefined);
  fetchMock.mockClear();
  expiredSession();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('C-1: several calls expiring together share ONE refresh', () => {
  it('4 parallel calls with an expired token: exactly one refresh, all 4 succeed, the family is NOT revoked', async () => {
    const { auth, authed } = await load();
    auth.setAccessToken('access-expired');
    const results = await Promise.all(
      [1, 2, 3, 4].map((i) => authed((a) => a.meAccess().then(() => i))),
    );
    expect(results).toEqual([1, 2, 3, 4]);
    expect(api.refreshCalls).toBe(1);
    expect(api.revokedFamily).toBe(false);
    expect(auth.getAccessToken()).toBe('access-1');
    expect(api.jar).toBe('refresh-1');
  });

  it('CONTROL: two refreshes in parallel with the same cookie DO revoke the family (what the old per-call refresh did)', async () => {
    const { auth } = await load();
    // bypass the single flight on purpose: two independent clients, same cookie
    const [a, b] = await Promise.allSettled([auth.anonApi().refresh(), auth.anonApi().refresh()]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(api.revokedFamily).toBe(true);
  });

  it('bootstrapSession called twice at once (e.g. React StrictMode mounting twice) sends one refresh', async () => {
    const { auth } = await load();
    const [x, y] = await Promise.all([auth.bootstrapSession(), auth.bootstrapSession()]);
    expect([x, y]).toEqual([true, true]);
    expect(api.refreshCalls).toBe(1);
    expect(api.revokedFamily).toBe(false);
  });

  it('a call that failed with a token another call already replaced retries WITHOUT a second refresh', async () => {
    const { auth, authed } = await load();
    auth.setAccessToken('access-expired');
    api.readDelay = 60; // the 401 for the old token arrives AFTER another caller's refresh has finished
    api.refreshDelay = 5;
    const late = authed((a) => a.meAccess());
    await sleep(1); // `late` has been SENT with the expired token
    expect(await auth.bootstrapSession()).toBe(true);
    expect(api.refreshCalls).toBe(1);
    await expect(late).resolves.toMatchObject({ token: 'access-1' });
    expect(api.refreshCalls).toBe(1);
    expect(api.revokedFamily).toBe(false);
  });

  it('a refresh after the first one completes uses the NEW cookie and is a normal rotation (no reuse)', async () => {
    const { auth, authed } = await load();
    auth.setAccessToken('access-expired');
    await authed((a) => a.meAccess());
    api.access.clear(); // the new access token expires too
    await authed((a) => a.meAccess());
    expect(api.refreshCalls).toBe(2);
    expect(api.revokedFamily).toBe(false);
    expect(auth.getAccessToken()).toBe('access-2');
  });
});

describe('C-1: refresh success, failure and genuine sign-out', () => {
  it('refresh success: the retried call carries the new token', async () => {
    const { auth, authed } = await load();
    auth.setAccessToken('access-expired');
    await expect(authed((a) => a.meAccess())).resolves.toMatchObject({ token: 'access-1' });
  });

  it('a refused refresh (session ended) clears the token and rethrows the 401 for every waiting caller, so the screen signs out', async () => {
    const { auth, authed } = await load();
    auth.setAccessToken('access-expired');
    api.valid.clear(); // the server no longer knows the cookie (expired / revoked by sign-out elsewhere)
    const settled = await Promise.allSettled([1, 2, 3].map(() => authed((a) => a.meAccess())));
    for (const s of settled) {
      expect(s.status).toBe('rejected');
      expect((s as PromiseRejectedResult).reason).toMatchObject({
        status: 401,
        code: 'UNAUTHENTICATED',
      });
    }
    expect(api.refreshCalls).toBe(1);
    expect(auth.getAccessToken()).toBeNull();
    expect(await auth.bootstrapSession()).toBe(false);
  });

  it('a revoked session (the API rejects the refreshed token too) gives a 401 after ONE retry — never a loop', async () => {
    const { auth, authed } = await load();
    auth.setAccessToken('access-expired');
    // the refresh succeeds, but the session behind it is revoked: the server rejects every access token
    const realAdd = api.access.add.bind(api.access);
    api.access.add = () => api.access;
    await expect(authed((a) => a.meAccess())).rejects.toMatchObject({ status: 401 });
    expect(api.refreshCalls).toBe(1);
    api.access.add = realAdd;
  });

  it('network failure during the refresh: the caller gets the NETWORK error, not a 401, so the cashier is not signed out', async () => {
    const { auth, authed } = await load();
    auth.setAccessToken('access-expired');
    api.refreshNetworkFailure = true;
    const err = await authed((a) => a.meAccess()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as { status?: number }).status).toBeUndefined();
    // the cookie was not used, so the next attempt recovers normally
    await expect(authed((a) => a.meAccess())).resolves.toMatchObject({ token: 'access-1' });
    expect(api.revokedFamily).toBe(false);
  });

  it('a 5xx during the refresh is reported as that 5xx (not a sign-out)', async () => {
    const { auth, authed } = await load();
    auth.setAccessToken('access-expired');
    api.refreshServerError = true;
    await expect(authed((a) => a.meAccess())).rejects.toMatchObject({ status: 503 });
  });

  it('a wrong step-up code (401 MFA_FAILED) is NOT retried and does not refresh (C-3)', async () => {
    const { auth, authed } = await load();
    auth.setAccessToken('access-expired');
    await expect(authed((a) => a.stepUp('000000'))).rejects.toMatchObject({
      status: 401,
      code: 'MFA_FAILED',
    });
    expect(api.refreshCalls).toBe(0);
    expect(
      fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/v1/auth/step-up')),
    ).toHaveLength(1);
  });

  it('a non-401 error is never retried', async () => {
    const { auth, authed } = await load();
    auth.setAccessToken('access-1');
    api.access.add('access-1');
    const boom = Object.assign(new Error('x'), {});
    await expect(
      authed(async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(api.refreshCalls).toBe(0);
  });
});

describe('C-1: tabs take turns through the Web Locks API', () => {
  it('refreshes run inside navigator.locks.request with the shared lock name, exclusively', async () => {
    const order: string[] = [];
    let held = false;
    const request = vi.fn(
      async (name: string, opts: { mode: string }, fn: () => Promise<unknown>) => {
        expect(name).toBe('flower-pos-auth-refresh');
        expect(opts.mode).toBe('exclusive');
        while (held) await sleep(1);
        held = true;
        order.push('enter');
        try {
          return await fn();
        } finally {
          order.push('leave');
          held = false;
        }
      },
    );
    vi.stubGlobal('navigator', { locks: { request } });
    // two "tabs" = two independent module instances sharing ONE cookie jar and ONE lock manager
    const tabA = await load();
    const tabB = await load();
    tabA.auth.setAccessToken('access-expired');
    tabB.auth.setAccessToken('access-expired');
    const [a, b] = await Promise.all([
      tabA.authed((x) => x.meAccess()),
      tabB.authed((x) => x.meAccess()),
    ]);
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['enter', 'leave', 'enter', 'leave']);
    // the second tab rotated the cookie the first tab left behind: two clean rotations, no reuse
    expect(api.refreshCalls).toBe(2);
    expect(api.revokedFamily).toBe(false);
  });

  it('CONTROL: without the lock, two tabs refreshing at once lose the session', async () => {
    vi.stubGlobal('navigator', {});
    const tabA = await load();
    const tabB = await load();
    tabA.auth.setAccessToken('access-expired');
    tabB.auth.setAccessToken('access-expired');
    await Promise.allSettled([tabA.authed((x) => x.meAccess()), tabB.authed((x) => x.meAccess())]);
    expect(api.revokedFamily).toBe(true);
  });
});

describe('C-1 review follow-ups', () => {
  it.each([429, 408])(
    'a %i from a gateway or limiter in front of the refresh is an outage, not a sign-out: the token and cookie are kept',
    async (status) => {
      const { auth, authed } = await load();
      auth.setAccessToken('access-expired');
      api.refreshGatewayStatus = status;
      await expect(authed((a) => a.meAccess())).rejects.toMatchObject({ status });
      expect(auth.getAccessToken()).toBe('access-expired');
      // the cookie was never consumed, so the next call recovers
      await expect(authed((a) => a.meAccess())).resolves.toMatchObject({ token: 'access-1' });
      expect(api.revokedFamily).toBe(false);
    },
  );

  it('a 403 CSRF_BLOCKED refresh is a refusal: the session is treated as ended', async () => {
    const { auth } = await load();
    fetchMock.mockImplementationOnce(async () =>
      json({ error: { code: 'CSRF_BLOCKED', message: 'x' } }, 403),
    );
    expect((await auth.refreshSession()).kind).toBe('ended');
  });

  it('sign-out with an EXPIRED in-memory token still revokes the session on the server (refresh once, then logout)', async () => {
    const { auth } = await load();
    auth.setAccessToken('access-expired');
    await auth.signOut();
    expect(api.logouts).toBe(1);
    expect(api.refreshCalls).toBe(1);
    expect(auth.getAccessToken()).toBeNull();
    expect(api.jar).toBeNull();
  });

  it('sign-out with a live token revokes without refreshing', async () => {
    const { auth } = await load();
    await auth.bootstrapSession();
    const calls = api.refreshCalls;
    await auth.signOut();
    expect(api.logouts).toBe(1);
    expect(api.refreshCalls).toBe(calls);
  });

  it('a refresh that finishes AFTER sign-out does not put a token back in memory', async () => {
    const { auth } = await load();
    await auth.bootstrapSession(); // live token access-1, cookie refresh-1
    api.decideAtArrival = true; // the server rotates as soon as the request arrives …
    api.refreshDelay = 40; // … but the answer reaches the tab late
    const late = auth.refreshSession();
    await sleep(1);
    await auth.signOut(); // completes while the refresh answer is still on its way
    expect(api.logouts).toBe(1);
    await late;
    expect(auth.getAccessToken()).toBeNull();
  });
});

describe('C-1 round-2 follow-up: a refresh queued behind another tab', () => {
  it('a refresh REQUESTED before sign-out but granted the lock after it does not put a token back', async () => {
    let releaseOther!: () => void;
    const otherTabHolds = new Promise<void>((r) => (releaseOther = r));
    let held: Promise<unknown> = Promise.resolve();
    const request = vi.fn((_n: string, _o: unknown, fn: () => Promise<unknown>) => {
      const run = held.then(() => fn());
      held = run.catch(() => undefined);
      return run;
    });
    vi.stubGlobal('navigator', { locks: { request } });
    const { auth } = await load();
    await auth.bootstrapSession(); // live token access-1, cookie refresh-1
    // another tab holds the lock
    held = otherTabHolds;
    const queued = auth.refreshSession(); // requested now, runs when the other tab releases the lock
    // sign-out: the revoke never reaches the server (network blip), so the refresh cookie survives
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError('Failed to fetch');
    });
    await auth.signOut();
    expect(auth.getAccessToken()).toBeNull();
    releaseOther();
    await queued; // the server rotates the surviving cookie …
    expect(api.refreshCalls).toBe(2); // the bootstrap, then the queued refresh really reached the server
    expect(auth.getAccessToken()).toBeNull(); // … but the signed-out tab does not take the token
  });
});
