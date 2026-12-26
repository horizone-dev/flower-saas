import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
// the parser Next uses when it copies the proxy's Set-Cookie into the render's cookie store (and back out on a redirect)
import { parseSetCookie } from 'next/dist/compiled/@edge-runtime/cookies';

/**
 * C-2: Owner Web keeps the owner signed in past the 10-minute access-token lifetime by refreshing in the Next.js proxy, with the existing
 * body-token refresh endpoint. The fake API below rotates like the real one (apps/api refresh-token.store.ts): a refresh token works ONCE, a
 * reused one revokes the family (401 REFRESH_REUSED), an unknown or revoked one is 401 REFRESH_INVALID.
 */
const API = 'http://api.test';

interface Fake {
  valid: Set<string>;
  used: Set<string>;
  calls: number;
  revoked: boolean;
  seq: number;
  delay: number;
  fail: 'network' | '5xx' | '429' | null;
  /** every access token the fake API issued, in order */
  issued: string[];
}
let api: Fake;

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  expect(String(input)).toBe(`${API}/v1/auth/refresh`);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  // the server-side refresh uses the BODY transport: no cookie, no X-Auth-Transport
  expect(headers['x-auth-transport']).toBeUndefined();
  expect(headers['cookie']).toBeUndefined();
  api.calls += 1;
  const { refreshToken } = JSON.parse(String(init?.body)) as { refreshToken?: string };
  await new Promise((r) => setTimeout(r, api.delay));
  if (api.fail === 'network') throw new TypeError('fetch failed');
  if (api.fail === '5xx') return json({ error: { code: 'INTERNAL_ERROR', message: 'down' } }, 503);
  if (api.fail === '429') return new Response('slow down', { status: 429 });
  if (!refreshToken) return json({ error: { code: 'REFRESH_MISSING', message: 'x' } }, 400);
  if (api.used.has(refreshToken)) {
    api.revoked = true;
    api.valid.clear();
    return json({ error: { code: 'REFRESH_REUSED', message: 'x' } }, 401);
  }
  if (!api.valid.has(refreshToken))
    return json({ error: { code: 'REFRESH_INVALID', message: 'x' } }, 401);
  api.valid.delete(refreshToken);
  api.used.add(refreshToken);
  api.seq += 1;
  const next = `rt-${api.seq}`;
  api.valid.add(next);
  const accessToken = jwt(nowSec() + 600, api.seq);
  api.issued.push(accessToken);
  return json({ status: 'ok', accessToken, refreshToken: next, expiresIn: 600 });
}

const nowSec = () => Math.floor(Date.now() / 1000);
function jwt(exp: number, n = 0): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256' })}.${b64({ sid: 's', exp, n })}.sig`;
}

function req(cookies: Record<string, string>, path = '/products', method = 'GET'): NextRequest {
  const cookie = Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  return new NextRequest(`http://owner.test${path}`, { method, headers: cookie ? { cookie } : {} });
}

/** the cookie header the proxy forwards to the page / server action render (Next's request-override mechanism) */
function forwardedCookie(res: Response): string | null {
  return res.headers.get('x-middleware-request-cookie');
}

async function load() {
  vi.resetModules();
  return import('./proxy');
}

beforeEach(() => {
  api = {
    valid: new Set(['rt-0']),
    used: new Set(),
    calls: 0,
    revoked: false,
    seq: 0,
    delay: 15,
    fail: null,
    issued: [],
  };
  vi.stubEnv('API_BASE_URL', API);
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('proxy: when it refreshes', () => {
  it('a valid access token is passed through untouched, with no refresh call', async () => {
    const { proxy } = await load();
    const res = await proxy(req({ ow_access: jwt(nowSec() + 500), ow_refresh: 'rt-0' }));
    expect(api.calls).toBe(0);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(forwardedCookie(res)).toBeNull();
  });

  it('no refresh cookie: nothing to do (the layout sends the owner to /login)', async () => {
    const { proxy } = await load();
    const res = await proxy(req({ ow_access: jwt(nowSec() - 10) }));
    expect(api.calls).toBe(0);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('an expired access token is refreshed: new cookies on the response AND on the forwarded request', async () => {
    const { proxy } = await load();
    const res = await proxy(req({ ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' }));
    expect(api.calls).toBe(1);
    const setCookie = res.headers.getSetCookie();
    const access = setCookie.find((c) => c.startsWith('ow_access='));
    const refresh = setCookie.find((c) => c.startsWith('ow_refresh='));
    expect(access).toMatch(/HttpOnly/i);
    expect(access).toMatch(/SameSite=lax/i);
    expect(access).toMatch(/Path=\//);
    expect(access).toMatch(/Max-Age=43200/);
    expect(refresh).toMatch(/^ow_refresh=rt-1;/);
    expect(refresh).toMatch(/HttpOnly/i);
    expect(refresh).toMatch(/Max-Age=2592000/);
    expect(forwardedCookie(res)).toContain('ow_refresh=rt-1');
    // the exact token the API issued, on the response AND on the forwarded request (never the expired one it arrived with)
    expect(api.issued).toHaveLength(1);
    expect(access?.startsWith(`ow_access=${api.issued[0]};`)).toBe(true);
    expect(forwardedCookie(res)).toContain(`ow_access=${api.issued[0]}`);
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0');
  });

  it('a missing access cookie with a live refresh cookie is refreshed too', async () => {
    const { proxy } = await load();
    const res = await proxy(req({ ow_refresh: 'rt-0' }));
    expect(api.calls).toBe(1);
    expect(forwardedCookie(res)).toContain('ow_refresh=rt-1');
  });

  it('a server-action POST is refreshed the same way (so sign-out reaches the API with a live token)', async () => {
    const { proxy } = await load();
    const res = await proxy(
      req({ ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' }, '/products', 'POST'),
    );
    expect(api.calls).toBe(1);
    expect(forwardedCookie(res)).toContain('ow_refresh=rt-1');
  });

  it('the proxy never trusts the token: a forged far-future exp is simply passed on for the API to reject', async () => {
    const { proxy } = await load();
    const res = await proxy(req({ ow_access: jwt(nowSec() + 10 ** 9), ow_refresh: 'rt-0' }));
    expect(api.calls).toBe(0);
    expect(forwardedCookie(res)).toBeNull();
  });
});

describe('proxy: concurrency and multiple tabs', () => {
  it('several parallel requests (tabs) carrying the same expired cookies make ONE rotation; the family survives', async () => {
    const { proxy } = await load();
    const cookies = { ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' };
    const out = await Promise.all(Array.from({ length: 6 }, () => proxy(req(cookies))));
    expect(api.calls).toBe(1);
    expect(api.revoked).toBe(false);
    for (const r of out) expect(forwardedCookie(r)).toContain('ow_refresh=rt-1');
  });

  it('a tab that sends the OLD cookie just after the rotation finished gets the same new cookies (no reuse revocation)', async () => {
    const { proxy } = await load();
    const cookies = { ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' };
    await proxy(req(cookies));
    const late = await proxy(req(cookies));
    expect(api.calls).toBe(1);
    expect(api.revoked).toBe(false);
    expect(forwardedCookie(late)).toContain('ow_refresh=rt-1');
  });

  it('CONTROL: the same two requests without the single flight revoke the family (the race this prevents)', async () => {
    const { createSessionRefresher } = await import('./lib/session-refresh');
    const { refreshWithApi } = await load();
    const a = createSessionRefresher({ refresh: refreshWithApi, now: () => 0, graceMs: 0 });
    const b = createSessionRefresher({ refresh: refreshWithApi, now: () => 0, graceMs: 0 });
    await Promise.all([a('rt-0'), b('rt-0')]);
    expect(api.revoked).toBe(true);
  });
});

describe('proxy: refresh failure, revoked sessions', () => {
  it('a revoked session (signed out elsewhere: 401 REFRESH_INVALID) clears BOTH cookies on the response and the forwarded request', async () => {
    const { proxy } = await load();
    api.valid.clear();
    const res = await proxy(req({ ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' }));
    const setCookie = res.headers.getSetCookie().join('\n');
    expect(setCookie).toMatch(/ow_access=;.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i);
    expect(setCookie).toMatch(/ow_refresh=;.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i);
    const fwd = forwardedCookie(res) ?? '';
    expect(fwd).not.toContain('ow_access=');
    expect(fwd).not.toContain('ow_refresh=');
  });

  it('a reused refresh token (401 REFRESH_REUSED, the family is revoked by the API) also clears the cookies', async () => {
    const { proxy } = await load();
    api.used.add('rt-old');
    const res = await proxy(req({ ow_refresh: 'rt-old' }));
    expect(res.headers.getSetCookie().join('\n')).toMatch(/ow_refresh=;/);
  });

  it('other cookies on the request survive a clear', async () => {
    const { proxy } = await load();
    api.valid.clear();
    const res = await proxy(req({ ow_access: 'x', ow_refresh: 'rt-0', ow_company: 'c-1' }));
    expect(forwardedCookie(res)).toContain('ow_company=c-1');
  });

  it('API unreachable or 5xx: the cookies are left exactly as they were (no sign-out on an outage) and the next request retries', async () => {
    const { proxy } = await load();
    const cookies = { ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' };
    api.fail = 'network';
    let res = await proxy(req(cookies));
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(forwardedCookie(res)).toBeNull();
    api.fail = '5xx';
    res = await proxy(req(cookies));
    expect(res.headers.get('set-cookie')).toBeNull();
    api.fail = null;
    res = await proxy(req(cookies));
    expect(forwardedCookie(res)).toContain('ow_refresh=rt-1');
    expect(api.calls).toBe(3);
  });

  it('server-side expiry is not extended by the proxy: an expired refresh token stays refused', async () => {
    const { proxy } = await load();
    api.valid.clear(); // the API's 30-day refresh lifetime is over
    const res = await proxy(req({ ow_refresh: 'rt-0' }));
    expect(res.headers.getSetCookie().join('\n')).toMatch(/ow_refresh=;/);
    expect(api.calls).toBe(1);
  });
});

describe('proxy: matcher', () => {
  it('skips static assets and Next internals', async () => {
    const { config } = await load();
    const re = new RegExp(`^${config.matcher[0]}$`);
    for (const p of ['/products', '/stock', '/login', '/', '/products/abc'])
      expect(re.test(p)).toBe(true);
    for (const p of ['/_next/static/chunk.js', '/_next/image', '/favicon.ico', '/logo.png'])
      expect(re.test(p)).toBe(false);
  });
});

describe('proxy: review follow-ups', () => {
  it('/login is never refreshed (a static, publicly cacheable page) and gets no session cookie', async () => {
    const { proxy } = await load();
    for (const method of ['GET', 'POST']) {
      const res = await proxy(
        req({ ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' }, '/login', method),
      );
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(forwardedCookie(res)).toBeNull();
    }
    expect(api.calls).toBe(0);
  });

  it('a response that CLEARS the session cookies is also private, no-store', async () => {
    const { proxy } = await load();
    api.valid.clear();
    const res = await proxy(req({ ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' }));
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0');
  });

  it('a pass-through response carries no Cache-Control from the proxy (the page decides)', async () => {
    const { proxy } = await load();
    const res = await proxy(req({ ow_access: jwt(nowSec() + 500), ow_refresh: 'rt-0' }));
    expect(res.headers.get('cache-control')).toBeNull();
  });

  it('someone holding ONLY a copied refresh token gets nothing from the grace window: the API sees the reuse and revokes the family', async () => {
    const { proxy } = await load();
    await proxy(req({ ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' })); // the owner's browser rotates rt-0 -> rt-1
    const thief = await proxy(req({ ow_refresh: 'rt-0' })); // without the owner's access cookie
    expect(api.calls).toBe(2);
    expect(api.revoked).toBe(true); // the API's reuse detection ran, exactly as without Owner Web in between
    expect(thief.headers.getSetCookie().join('\n')).toMatch(/ow_refresh=;/);
    expect(forwardedCookie(thief) ?? '').not.toContain('rt-1');
  });

  it('a 429 from a limiter or gateway is an outage: the cookies are kept', async () => {
    const { proxy } = await load();
    api.fail = '429';
    const res = await proxy(req({ ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' }));
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(forwardedCookie(res)).toBeNull();
  });
});

describe('proxy: clearing survives Next re-reading the cookies', () => {
  it('each clearing Set-Cookie still deletes the cookie after Next parses it again (Next drops a falsy maxAge: 0, so an Expires date must carry it)', async () => {
    const { proxy } = await load();
    api.valid.clear();
    const res = await proxy(req({ ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' }));
    const parsed = res.headers.getSetCookie().map((c) => parseSetCookie(c)!);
    expect(parsed.map((c) => c.name).sort()).toEqual(['ow_access', 'ow_refresh']);
    for (const c of parsed) {
      expect(c.value ?? '').toBe(''); // Next's parser drops an empty value too
      expect(c.expires).toBeInstanceOf(Date);
      expect((c.expires as Date).getTime()).toBeLessThanOrEqual(Date.now());
      expect(c.httpOnly).toBe(true);
      expect(c.path).toBe('/');
    }
  });
});

describe('proxy: the default grace window', () => {
  it('a straggler with the old cookies is served the new tokens inside ROTATION_GRACE_MS, and sent to the API (reuse) after it', async () => {
    const { ROTATION_GRACE_MS } = await import('./lib/session-refresh');
    let t = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => t);
    const { proxy } = await load(); // the refresher captures the (mocked) clock when the module loads
    const cookies = { ow_access: jwt(nowSec() - 10), ow_refresh: 'rt-0' };
    await proxy(req(cookies));
    expect(api.calls).toBe(1);
    t += ROTATION_GRACE_MS - 1_000;
    expect(forwardedCookie(await proxy(req(cookies)))).toContain('ow_refresh=rt-1');
    expect(api.calls).toBe(1);
    t += 2_000; // now past the window
    const late = await proxy(req(cookies));
    expect(api.calls).toBe(2);
    expect(api.revoked).toBe(true); // the spent token reached the API's reuse detection
    expect(late.headers.getSetCookie().join('\n')).toMatch(/ow_refresh=;/);
    vi.restoreAllMocks();
  });
});
