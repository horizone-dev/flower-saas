import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@flower/api-client';
import {
  accessTokenNeedsRefresh,
  createSessionRefresher,
  REFRESH_SKEW_SECONDS,
  ROTATION_GRACE_MS,
} from './session-refresh';

/** an unsigned JWT-shaped token with the given `exp` (the proxy only reads `exp` to decide WHEN to refresh; the API verifies every token) */
function jwt(exp: number | undefined): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256' })}.${b64(exp === undefined ? { sid: 's' } : { sid: 's', exp })}.sig`;
}

describe('accessTokenNeedsRefresh', () => {
  const now = 1_800_000_000;
  it('a missing access cookie needs a refresh', () => {
    expect(accessTokenNeedsRefresh(undefined, now)).toBe(true);
    expect(accessTokenNeedsRefresh('', now)).toBe(true);
  });
  it('an expired token needs a refresh', () => {
    expect(accessTokenNeedsRefresh(jwt(now - 1), now)).toBe(true);
  });
  it(`a token within ${REFRESH_SKEW_SECONDS}s of expiry needs a refresh (no request starts with a token that dies on the way)`, () => {
    expect(accessTokenNeedsRefresh(jwt(now + REFRESH_SKEW_SECONDS), now)).toBe(true);
  });
  it('a token with time left does not', () => {
    expect(accessTokenNeedsRefresh(jwt(now + REFRESH_SKEW_SECONDS + 1), now)).toBe(false);
    expect(accessTokenNeedsRefresh(jwt(now + 600), now)).toBe(false);
  });
  it('a malformed token or one without a numeric exp needs a refresh', () => {
    for (const t of [
      'garbage',
      'a.b',
      'a.%%%.c',
      jwt(undefined),
      `x.${Buffer.from('"str"').toString('base64url')}.y`,
    ]) {
      expect(accessTokenNeedsRefresh(t, now)).toBe(true);
    }
  });
});

describe('createSessionRefresher: single flight + rotation grace', () => {
  function setup() {
    let clock = 0;
    let seq = 0;
    const refresh = vi.fn(async (rt: string) => {
      await new Promise((r) => setTimeout(r, 10));
      seq += 1;
      return { status: 'ok' as const, accessToken: `access-${seq}`, refreshToken: `${rt}>r${seq}` };
    });
    const refresher = createSessionRefresher({ refresh, now: () => clock, graceMs: 10_000 });
    return { refresh, refresher, tick: (ms: number) => (clock += ms) };
  }

  it('N concurrent requests with the same refresh cookie make ONE refresh call and get the same new tokens', async () => {
    const { refresh, refresher } = setup();
    const out = await Promise.all(Array.from({ length: 8 }, () => refresher('rt-0', 'old-access')));
    expect(refresh).toHaveBeenCalledTimes(1);
    for (const o of out)
      expect(o).toEqual({ kind: 'ok', accessToken: 'access-1', refreshToken: 'rt-0>r1' });
  });

  it('a straggler (another tab still sending the OLD cookie) inside the grace window reuses the result: no second rotation, no reuse revocation', async () => {
    const { refresh, refresher, tick } = setup();
    await refresher('rt-0', 'old-access');
    tick(9_999);
    expect(await refresher('rt-0', 'old-access')).toEqual({
      kind: 'ok',
      accessToken: 'access-1',
      refreshToken: 'rt-0>r1',
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('after the grace window the old token is sent to the API again (which then applies its own reuse detection)', async () => {
    const { refresh, refresher, tick } = setup();
    await refresher('rt-0', 'old-access');
    tick(10_001);
    await refresher('rt-0', 'old-access');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('different refresh tokens (different users / sessions) never share a result', async () => {
    const { refresh, refresher } = setup();
    const [a, b] = await Promise.all([refresher('rt-A'), refresher('rt-B')]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(a).not.toEqual(b);
  });

  it('the cache is keyed by a hash, never by the raw token', async () => {
    const { refresher } = setup();
    await refresher('rt-secret-value', 'access-secret-value');
    const keys = refresher.__keysForTest();
    expect(keys).toHaveLength(1); // the rotation IS cached (so this checks a real key)
    expect(JSON.stringify(keys)).not.toContain('rt-secret-value');
    expect(JSON.stringify(keys)).not.toContain('access-secret-value');
  });

  it('a refused refresh (401 REFRESH_INVALID / REFRESH_REUSED, 400 REFRESH_MISSING) is "ended" and shared by concurrent callers', async () => {
    for (const [status, code] of [
      [401, 'REFRESH_INVALID'],
      [401, 'REFRESH_REUSED'],
      [400, 'REFRESH_MISSING'],
    ] as const) {
      const refresh = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 5));
        throw new ApiError(status, code, 'no');
      });
      const refresher = createSessionRefresher({ refresh, now: () => 0, graceMs: 10_000 });
      // three requests from the same browser (same access cookie)
      const out = await Promise.all([
        refresher('rt', 'acc'),
        refresher('rt', 'acc'),
        refresher('rt', 'acc'),
      ]);
      expect(out).toEqual([{ kind: 'ended' }, { kind: 'ended' }, { kind: 'ended' }]);
      expect(refresh).toHaveBeenCalledTimes(1);
    }
  });

  it('an ok answer without both tokens is treated as ended (the old refresh token is spent and must not be retried)', async () => {
    const refresh = vi.fn(async () => ({ status: 'ok' as const, accessToken: 'a' }));
    const refresher = createSessionRefresher({ refresh, now: () => 0, graceMs: 10_000 });
    expect(await refresher('rt')).toEqual({ kind: 'ended' });
  });

  it('a network failure or 5xx is "unavailable" and NOT cached: the next request tries again', async () => {
    let calls = 0;
    const refresh = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      if (calls === 2) throw new ApiError(503, 'INTERNAL_ERROR', 'down');
      return { status: 'ok' as const, accessToken: 'a', refreshToken: 'r' };
    });
    const refresher = createSessionRefresher({ refresh, now: () => 0, graceMs: 10_000 });
    expect(await refresher('rt')).toEqual({ kind: 'unavailable' });
    expect(await refresher('rt')).toEqual({ kind: 'unavailable' });
    expect(await refresher('rt')).toEqual({ kind: 'ok', accessToken: 'a', refreshToken: 'r' });
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('the cache is bounded', async () => {
    const refresh = vi.fn(async (rt: string) => ({
      status: 'ok' as const,
      accessToken: rt,
      refreshToken: rt,
    }));
    const refresher = createSessionRefresher({
      refresh,
      now: () => 0,
      graceMs: 10_000,
      maxEntries: 3,
    });
    for (const rt of ['a', 'b', 'c', 'd', 'e']) await refresher(rt, 'old-access');
    expect(refresher.__keysForTest().length).toBe(3);
  });
});

describe('createSessionRefresher: review follow-ups', () => {
  const ok = (rt: string) => ({
    status: 'ok' as const,
    accessToken: `a-${rt}`,
    refreshToken: `${rt}>`,
  });

  it('the same refresh token with a DIFFERENT bound access cookie is a separate request (no grace handout)', async () => {
    const refresh = vi.fn(async (rt: string) => ok(rt));
    const r = createSessionRefresher({ refresh, now: () => 0, graceMs: 10_000 });
    await r('rt', 'access-A');
    await r('rt', 'access-A');
    expect(refresh).toHaveBeenCalledTimes(1);
    await r('rt', 'access-B');
    await r('rt');
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('a refused refresh is NOT cached once settled (only successful rotations are)', async () => {
    const refresh = vi.fn(async () => {
      throw new ApiError(401, 'REFRESH_INVALID', 'no');
    });
    const r = createSessionRefresher({ refresh, now: () => 0, graceMs: 10_000 });
    expect(await r('junk')).toEqual({ kind: 'ended' });
    expect(await r('junk')).toEqual({ kind: 'ended' });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(r.__keysForTest()).toHaveLength(0);
  });

  it.each([
    [403, 'CSRF_BLOCKED', 'ended'],
    [400, 'VALIDATION', 'ended'],
    [429, 'RATE_LIMITED', 'unavailable'],
    [408, 'UNKNOWN', 'unavailable'],
    [404, 'NOT_FOUND', 'unavailable'],
  ] as const)('a %i %s is "%s"', async (status, code, kind) => {
    const r = createSessionRefresher({
      refresh: async () => {
        throw new ApiError(status, code, 'x');
      },
      now: () => 0,
    });
    expect((await r('rt')).kind).toBe(kind);
  });

  it('a flood of other tokens never evicts a rotation still in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const refresh = vi.fn(async (rt: string) => {
      if (rt === 'owner') await gate;
      return ok(rt);
    });
    const r = createSessionRefresher({ refresh, now: () => 0, graceMs: 10_000, maxEntries: 3 });
    const first = r('owner', 'acc');
    for (let i = 0; i < 20; i++) await r(`junk-${i}`, 'acc'); // settled ok entries: they DO fill the cache and force eviction
    const second = r('owner', 'acc'); // a sibling request from the same browser
    release();
    expect(await first).toEqual(await second);
    expect(refresh.mock.calls.filter(([rt]) => rt === 'owner')).toHaveLength(1);
    expect(r.__keysForTest().length).toBeLessThanOrEqual(3);
  });
});

describe('createSessionRefresher: a request without an access cookie', () => {
  it('shares nothing — not even a rotation in flight — so a copied refresh token alone always reaches the API', async () => {
    let n = 0;
    const refresh = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 5));
      n += 1;
      return { status: 'ok' as const, accessToken: `a${n}`, refreshToken: `r${n}` };
    });
    const r = createSessionRefresher({ refresh, now: () => 0, graceMs: 10_000 });
    const [x, y] = await Promise.all([r('rt'), r('rt', '')]);
    expect(refresh).toHaveBeenCalledTimes(2); // each went to the API (whose reuse detection decides)
    expect(x).not.toEqual(y);
    expect(r.__keysForTest()).toHaveLength(0);
  });
});

describe('ROTATION_GRACE_MS', () => {
  it('is short: a replay of BOTH copied cookies is handed new tokens only inside this window', () => {
    expect(ROTATION_GRACE_MS).toBeGreaterThanOrEqual(5_000);
    expect(ROTATION_GRACE_MS).toBeLessThanOrEqual(15_000);
  });
});

describe('createSessionRefresher.withSource: where a result came from (the proxy redirects only a fresh rotation)', () => {
  function setup(answer: 'ok' | 'refused' = 'ok') {
    let clock = 0;
    let seq = 0;
    const refresh = vi.fn(async (rt: string) => {
      await new Promise((r) => setTimeout(r, 10));
      if (answer === 'refused') throw new ApiError(401, 'REFRESH_INVALID', 'x');
      seq += 1;
      return { status: 'ok' as const, accessToken: `access-${seq}`, refreshToken: `${rt}>r${seq}` };
    });
    const refresher = createSessionRefresher({ refresh, now: () => clock, graceMs: 10_000 });
    return { refresh, refresher, tick: (ms: number) => (clock += ms) };
  }

  it('the request that starts the API call is "rotated"; requests sharing it while it is in flight are "joined"', async () => {
    const { refresh, refresher } = setup();
    const [a, b, c] = await Promise.all([
      refresher.withSource('rt-0', 'acc'),
      refresher.withSource('rt-0', 'acc'),
      refresher('rt-0', 'acc'),
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(a.source).toBe('rotated');
    expect(b.source).toBe('joined');
    expect(a.result).toEqual({ kind: 'ok', accessToken: 'access-1', refreshToken: 'rt-0>r1' });
    expect(b.result).toEqual(a.result);
    expect(c).toEqual(a.result); // the plain call is unchanged
  });

  it('a request served from a FINISHED rotation inside the grace window is "grace" (its browser has not stored the new cookies)', async () => {
    const { refresh, refresher, tick } = setup();
    await refresher.withSource('rt-0', 'acc');
    tick(9_999);
    const late = await refresher.withSource('rt-0', 'acc');
    expect(late.source).toBe('grace');
    expect(late.result).toEqual({ kind: 'ok', accessToken: 'access-1', refreshToken: 'rt-0>r1' });
    expect(refresh).toHaveBeenCalledTimes(1);
    tick(2);
    expect((await refresher.withSource('rt-0', 'acc')).source).toBe('rotated'); // past the window: the API again
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('a request with no access cookie is "unshared": its own API call, nothing reused', async () => {
    const { refresh, refresher } = setup();
    const [x, y] = await Promise.all([
      refresher.withSource('rt-0'),
      refresher.withSource('rt-0', ''),
    ]);
    expect(x.source).toBe('unshared');
    expect(y.source).toBe('unshared');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('a refused rotation is never kept: the next request is "rotated" again', async () => {
    const { refresh, refresher } = setup('refused');
    const first = await refresher.withSource('rt-0', 'acc');
    expect(first).toEqual({ result: { kind: 'ended' }, source: 'rotated' });
    expect((await refresher.withSource('rt-0', 'acc')).source).toBe('rotated');
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
