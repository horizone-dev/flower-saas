import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
// the parser Next uses when it copies the proxy's Set-Cookie into the render's cookie store (and back out on a redirect)
import { parseSetCookie } from 'next/dist/compiled/@edge-runtime/cookies';
// what Next does to a same-host Location the proxy returns before it reaches the browser (server/web/adapter.js)
import { getRelativeURL } from 'next/dist/shared/lib/router/utils/relativize-url';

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
  /** lifetime of the access tokens it issues (seconds); the real API's is 600 */
  accessTtl: number;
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
  const accessToken = jwt(nowSec() + api.accessTtl, api.seq);
  api.issued.push(accessToken);
  return json({ status: 'ok', accessToken, refreshToken: next, expiresIn: 600 });
}

const nowSec = () => Math.floor(Date.now() / 1000);
function jwt(exp: number, n = 0): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256' })}.${b64({ sid: 's', exp, n })}.sig`;
}

function req(
  cookies: Record<string, string>,
  path = '/products',
  method = 'GET',
  headers: Record<string, string> = {},
): NextRequest {
  const cookie = Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  return new NextRequest(`http://owner.test${path}`, {
    method,
    headers: { ...headers, ...(cookie ? { cookie } : {}) },
  });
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
    accessTtl: 600,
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

/* ───────────── 307 rotate-before-render: a page navigation gets its rotated cookies BEFORE the page renders ───────────── */

/** the Fetch Metadata a browser sends with a top-level page navigation (typed URL, link, reload) */
const NAV = {
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-user': '?1',
  accept: 'text/html,application/xhtml+xml',
};
const HOP = 'ow_refresh_hop';
const nav = (
  cookies: Record<string, string>,
  path = '/products',
  extra: Record<string, string> = {},
) => req(cookies, path, 'GET', { ...NAV, ...extra });
/** a navigation to a raw URL (to reach paths a template literal would normalise) */
function navTo(url: string, cookies: Record<string, string>): NextRequest {
  const cookie = Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  return new NextRequest(url, { method: 'GET', headers: { ...NAV, cookie } });
}
/**
 * One FIXED expired access token (exp in 2001): the same browser always sends the same cookie pair. (Re-minting it from the clock would give a
 * different access cookie whenever two calls straddle a second boundary — a different grace-window key, i.e. a different browser.)
 */
const EXPIRED_ACCESS = jwt(1_000_000_000);
const expiredPair = (rt = 'rt-0') => ({ ow_access: EXPIRED_ACCESS, ow_refresh: rt });
const isRedirect = (res: Response) => res.status === 307;
/** the response lets the request through to the page (Next's marker for NextResponse.next()) */
const rendersPage = (res: Response) => res.headers.get('x-middleware-next') === '1';
/** the Location the BROWSER receives: Next relativises a same-host Location the proxy returns */
function browserLocation(res: Response, requestUrl: string): string | null {
  const loc = res.headers.get('location');
  if (loc === null) return null;
  return new URL(loc).host === new URL(requestUrl).host ? getRelativeURL(loc, requestUrl) : loc;
}
/** a browser cookie jar: apply the response's Set-Cookie headers exactly as Next re-reads them */
function store(res: Response, jar: Record<string, string>): Record<string, string> {
  const out = { ...jar };
  for (const raw of res.headers.getSetCookie()) {
    const c = parseSetCookie(raw)!;
    const gone =
      c.maxAge === 0 || (c.expires !== undefined && new Date(c.expires).getTime() <= Date.now());
    if (gone) delete out[c.name];
    else out[c.name] = c.value;
  }
  return out;
}
function cookieOf(res: Response, name: string): string | undefined {
  return res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
}

describe('proxy 307: a page navigation is rotated and redirected before it renders', () => {
  it('answers 307 to the SAME path and query, with the rotated cookies, no-store, and no render', async () => {
    const { proxy } = await load();
    const path = '/products?q=rose&page=2';
    const res = await proxy(nav(expiredPair(), path));
    expect(res.status).toBe(307);
    expect(api.calls).toBe(1);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.origin).toBe('http://owner.test');
    expect(loc.pathname + loc.search).toBe(path);
    expect(browserLocation(res, `http://owner.test${path}`)).toBe(path); // path-only on the wire
    expect(cookieOf(res, 'ow_access')?.startsWith(`ow_access=${api.issued[0]};`)).toBe(true);
    expect(cookieOf(res, 'ow_access')).toMatch(/HttpOnly/i);
    expect(cookieOf(res, 'ow_access')).toMatch(/Max-Age=43200/);
    expect(cookieOf(res, 'ow_refresh')).toMatch(/^ow_refresh=rt-1;.*HttpOnly/i);
    expect(cookieOf(res, 'ow_refresh')).toMatch(/Max-Age=2592000/);
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0');
    expect(rendersPage(res)).toBe(false);
    expect(forwardedCookie(res)).toBeNull();
  });

  it('marks the hop with a short-lived, HttpOnly, value-free cookie (the loop guard)', async () => {
    const { proxy } = await load();
    const hop = cookieOf(await proxy(nav(expiredPair())), HOP)!;
    expect(hop).toMatch(/^ow_refresh_hop=1;/);
    expect(hop).toMatch(/HttpOnly/i);
    expect(hop).toMatch(/SameSite=lax/i);
    expect(hop).toMatch(/Path=\//);
    const maxAge = Number(/Max-Age=(\d+)/i.exec(hop)?.[1]);
    expect(maxAge).toBeGreaterThan(0);
    expect(maxAge).toBeLessThanOrEqual(60);
  });

  it('the browser follows it carrying the new cookies: the page renders, no second refresh, nothing more set', async () => {
    const { proxy } = await load();
    const first = await proxy(nav(expiredPair(), '/stock?sort=name'));
    expect(first.status).toBe(307);
    const jar = store(first, expiredPair());
    expect(jar['ow_refresh']).toBe('rt-1');
    expect(jar['ow_access']).toBe(api.issued[0]);
    const second = await proxy(
      nav(jar, browserLocation(first, 'http://owner.test/stock?sort=name')!),
    );
    expect(isRedirect(second)).toBe(false);
    expect(rendersPage(second)).toBe(true);
    expect(second.headers.get('set-cookie')).toBeNull();
    expect(api.calls).toBe(1);
  });

  it('safe same-origin paths and query strings round-trip exactly', async () => {
    const paths = [
      '/',
      '/products',
      '/products/abc-123',
      '/stock?branch=b1&sort=-name',
      '/products?q=%D9%88%D8%B1%D8%AF&x=a%26b',
      '/security?next=%2F%2Fevil.example', // an encoded value in the QUERY is just data: it cannot move the origin
      '/products?',
    ];
    for (const [i, path] of paths.entries()) {
      const { proxy } = await load();
      api.valid.add(`rt-p${i}`);
      const res = await proxy(nav(expiredPair(`rt-p${i}`), path));
      expect(res.status, path).toBe(307);
      const loc = new URL(res.headers.get('location')!);
      expect(loc.origin, path).toBe('http://owner.test');
      const wire = browserLocation(res, `http://owner.test${path}`)!;
      expect(wire.startsWith('/') && !wire.startsWith('//'), path).toBe(true);
      const want = new URL(path, 'http://owner.test');
      const got = new URL(wire, 'http://owner.test');
      expect(got.origin + got.pathname + got.search, path).toBe(
        want.origin + want.pathname + want.search,
      );
    }
  });

  it('external, protocol-relative, backslash, encoded-slash, control-character and oversized destinations are never redirected (the refresh happens in place)', async () => {
    const urls = [
      'http://owner.test//evil.example/x',
      'http://owner.test///evil.example',
      'http://owner.test/\\evil.example/x',
      'http://owner.test/%2F%2Fevil.example',
      'http://owner.test/%2fevil.example',
      'http://owner.test/%5Cevil.example',
      'http://owner.test/%5cevil.example',
      'http://owner.test/a%0d%0aLocation:%20http://evil.example',
      'http://owner.test/x%00y',
      'http://owner.test/x%09y',
      `http://owner.test/${'a'.repeat(3000)}`,
      `http://owner.test/products?q=${'b'.repeat(3000)}`,
    ];
    for (const [i, url] of urls.entries()) {
      const { proxy } = await load();
      api.valid.add(`rt-u${i}`);
      const res = await proxy(navTo(url, expiredPair(`rt-u${i}`)));
      expect(isRedirect(res), url).toBe(false);
      expect(res.headers.get('location'), url).toBeNull();
      expect(rendersPage(res), url).toBe(true);
      // still refreshed, in place exactly as before this change
      expect(forwardedCookie(res), url).toContain(`ow_refresh=${'rt-' + String(api.seq)}`);
    }
  });

  it('the Location never leaves the requested host, whatever forwarding headers claim', async () => {
    const { proxy } = await load();
    const res = await proxy(
      nav(expiredPair(), '/products', {
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'https',
        forwarded: 'host=evil.example',
      }),
    );
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get('location')!).host).toBe('owner.test');
    expect(browserLocation(res, 'http://owner.test/products')).toBe('/products');
  });
});

describe('proxy 307: what is NOT redirected (refreshed in place, exactly as before)', () => {
  // The RSC, `_rsc`, router-prefetch and state-tree cases are request shapes the proxy never receives from Next 16: Next deletes those headers
  // and that parameter before the proxy runs (next/dist/server/web/adapter.js), and in production such requests are excluded by their Fetch
  // Metadata (`fetch()` is never navigate/document — the "fetch() from the page" case). Those cases pin the backstop checks on their own.
  // The Sec-Purpose / Purpose cases are different: Next does not strip those headers and a browser's speculative prefetch sends navigate /
  // document Fetch Metadata, so that check is a primary guard and those cases test what really reaches the proxy.
  const cases: Array<[string, string, string, Record<string, string>]> = [
    [
      'a server action (POST + Next-Action)',
      'POST',
      '/products',
      { ...NAV, 'next-action': 'a1b2' },
    ],
    ['an RSC request (client-side navigation)', 'GET', '/products', { ...NAV, rsc: '1' }],
    ['an RSC request by query (_rsc)', 'GET', '/products?_rsc=abc', NAV],
    ['a router prefetch', 'GET', '/products', { ...NAV, 'next-router-prefetch': '1' }],
    [
      'a router state-tree request',
      'GET',
      '/products',
      { ...NAV, 'next-router-state-tree': '%5B%5D' },
    ],
    [
      'a browser speculative prefetch (Sec-Purpose)',
      'GET',
      '/products',
      { ...NAV, 'sec-purpose': 'prefetch' },
    ],
    ['a legacy prefetch (Purpose)', 'GET', '/products', { ...NAV, purpose: 'prefetch' }],
    [
      'a fetch() from the page',
      'GET',
      '/products',
      { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
    ],
    ['a navigation inside an iframe', 'GET', '/products', { ...NAV, 'sec-fetch-dest': 'iframe' }],
    ['a HEAD request', 'HEAD', '/products', NAV],
    ['a client that sends no Fetch Metadata', 'GET', '/products', {}],
  ];
  for (const [name, method, path, headers] of cases) {
    it(name, async () => {
      const { proxy } = await load();
      const res = await proxy(req(expiredPair(), path, method, headers));
      expect(isRedirect(res)).toBe(false);
      expect(res.headers.get('location')).toBeNull();
      expect(forwardedCookie(res)).toContain('ow_refresh=rt-1');
      expect(cookieOf(res, HOP)).toBeUndefined();
      expect(api.calls).toBe(1);
    });
  }

  it('/login navigations are still never refreshed or redirected', async () => {
    const { proxy } = await load();
    const res = await proxy(nav(expiredPair(), '/login'));
    expect(isRedirect(res)).toBe(false);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(api.calls).toBe(0);
  });

  it('a navigation whose access token is still valid passes straight through (no refresh, no redirect)', async () => {
    const { proxy } = await load();
    const res = await proxy(nav({ ow_access: jwt(nowSec() + 500), ow_refresh: 'rt-0' }));
    expect(rendersPage(res)).toBe(true);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(api.calls).toBe(0);
  });
});

describe('proxy 307: the loop guard', () => {
  it('a navigation that already carries the hop marker is never redirected again: refreshed in place, marker cleared', async () => {
    const { proxy } = await load();
    const res = await proxy(nav({ ...expiredPair(), [HOP]: '1' }));
    expect(isRedirect(res)).toBe(false);
    expect(forwardedCookie(res)).toContain('ow_refresh=rt-1');
    expect(cookieOf(res, HOP)).toMatch(/^ow_refresh_hop=;.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i);
    expect(store(res, { [HOP]: '1' })[HOP]).toBeUndefined();
  });

  it('a browser that did not store the redirect’s cookies comes back with the OLD ones: served in place from the grace window, no second redirect, no reuse revocation', async () => {
    const { proxy } = await load();
    const first = await proxy(nav(expiredPair()));
    expect(first.status).toBe(307);
    const again = await proxy(nav(expiredPair())); // same old cookies, no marker (nothing was stored)
    expect(isRedirect(again)).toBe(false);
    expect(rendersPage(again)).toBe(true);
    expect(forwardedCookie(again)).toContain('ow_refresh=rt-1');
    expect(api.calls).toBe(1);
    expect(api.revoked).toBe(false);
  });

  it('a browser that stores NOTHING is redirected at most once, never looped', async () => {
    const { proxy } = await load();
    let path = '/products?x=1';
    let redirects = 0;
    let last: Response | undefined;
    for (let hop = 0; hop < 20; hop++) {
      last = await proxy(nav(expiredPair(), path));
      if (!isRedirect(last)) break;
      redirects += 1;
      path = browserLocation(last, `http://owner.test${path}`)!;
    }
    expect(redirects).toBe(1);
    expect(rendersPage(last!)).toBe(true);
  });

  it('a browser that keeps the new refresh cookie but drops the access cookie is not looped (the marker stops it)', async () => {
    const { proxy } = await load();
    const first = await proxy(nav(expiredPair()));
    expect(first.status).toBe(307);
    const jar = store(first, expiredPair());
    delete jar['ow_access'];
    const second = await proxy(nav(jar));
    expect(isRedirect(second)).toBe(false);
    expect(forwardedCookie(second)).toContain('ow_refresh=rt-2');
    expect(api.calls).toBe(2);
  });

  it('a new access token this host already sees as expiring (clock skew) is delivered in place, never by redirect — however many hops a browser keeping every cookie makes', async () => {
    const { proxy } = await load();
    api.accessTtl = 30; // inside REFRESH_SKEW_SECONDS: every request would need a refresh again
    let jar: Record<string, string> = expiredPair();
    let redirects = 0;
    for (let hop = 0; hop < 10; hop++) {
      const res = await proxy(nav(jar));
      if (isRedirect(res)) redirects += 1;
      jar = store(res, jar);
    }
    expect(redirects).toBe(0);
  });
});

describe('proxy 307: a request with no access cookie (a returning owner whose 12-hour access cookie has gone)', () => {
  it('is redirected with the rotated cookies, and the follow-up that carries them renders with no further refresh', async () => {
    const { proxy } = await load();
    const first = await proxy(nav({ ow_refresh: 'rt-0' }, '/stock?b=1'));
    expect(first.status).toBe(307);
    expect(browserLocation(first, 'http://owner.test/stock?b=1')).toBe('/stock?b=1');
    expect(cookieOf(first, 'ow_refresh')).toMatch(/^ow_refresh=rt-1;/);
    expect(cookieOf(first, 'ow_access')?.startsWith(`ow_access=${api.issued[0]};`)).toBe(true);
    expect(cookieOf(first, HOP)).toMatch(/^ow_refresh_hop=1;/);
    const jar = store(first, { ow_refresh: 'rt-0' });
    const second = await proxy(nav(jar, '/stock?b=1'));
    expect(isRedirect(second)).toBe(false);
    expect(rendersPage(second)).toBe(true);
    expect(second.headers.get('set-cookie')).toBeNull();
    expect(api.calls).toBe(1);
  });

  it('a browser that keeps NOTHING from that redirect replays the spent token: the session ends (cleared, sent to sign in), never looped', async () => {
    const { proxy } = await load();
    const first = await proxy(nav({ ow_refresh: 'rt-0' }));
    expect(first.status).toBe(307);
    // no access cookie, so nothing is shared through the grace window: the follow-up goes to the API with the spent token
    const second = await proxy(nav({ ow_refresh: 'rt-0' }));
    expect(api.calls).toBe(2);
    expect(api.revoked).toBe(true);
    expect(isRedirect(second)).toBe(false);
    expect(second.headers.get('location')).toBeNull();
    expect(second.headers.getSetCookie().join('\n')).toMatch(/ow_refresh=;/);
    expect(forwardedCookie(second) ?? '').not.toContain('rt-1');
  });
});

describe('proxy 307: several tabs at once', () => {
  it('tabs navigating together while one rotation is in flight all share it: each is redirected with the same new cookies, and every follow-up renders with no further refresh', async () => {
    const { proxy } = await load();
    const outs = await Promise.all(
      ['/products', '/security', '/stock', '/products?tab=2', '/'].map((p) =>
        proxy(nav(expiredPair(), p)),
      ),
    );
    expect(api.calls).toBe(1);
    expect(api.revoked).toBe(false);
    // all five arrive while the one rotation is in flight: the first rotates, the other four JOIN it — and every one of them is redirected
    for (const r of outs) {
      expect(isRedirect(r)).toBe(true);
      expect(cookieOf(r, 'ow_refresh')).toMatch(/^ow_refresh=rt-1;/);
      expect(cookieOf(r, HOP)).toMatch(/^ow_refresh_hop=1;/);
    }
    const jar = store(outs[0]!, expiredPair());
    const follow = await Promise.all(
      ['/products', '/security', '/stock'].map((p) => proxy(nav(jar, p))),
    );
    for (const r of follow) {
      expect(rendersPage(r)).toBe(true);
      expect(r.headers.get('set-cookie')).toBeNull();
    }
    expect(api.calls).toBe(1);
  });

  it('a tab that arrives while another tab’s rotation is still in flight JOINS it and is redirected with the same new cookies', async () => {
    const { proxy } = await load();
    api.delay = 60;
    const a = proxy(nav(expiredPair(), '/products'));
    await new Promise((r) => setTimeout(r, 10)); // tab A's refresh call is now in flight
    expect(api.calls).toBe(1);
    const b = proxy(nav(expiredPair(), '/security?tab=b'));
    const [ra, rb] = await Promise.all([a, b]);
    expect(api.calls).toBe(1); // B did not refresh on its own
    expect(ra.status).toBe(307);
    expect(rb.status).toBe(307);
    expect(browserLocation(rb, 'http://owner.test/security?tab=b')).toBe('/security?tab=b');
    expect(cookieOf(rb, 'ow_refresh')).toMatch(/^ow_refresh=rt-1;/);
    expect(cookieOf(rb, 'ow_access')?.startsWith(`ow_access=${api.issued[0]};`)).toBe(true);
    expect(cookieOf(rb, HOP)).toMatch(/^ow_refresh_hop=1;/);
    const follow = await proxy(nav(store(rb, expiredPair()), '/security?tab=b'));
    expect(rendersPage(follow)).toBe(true);
    expect(api.calls).toBe(1);
    expect(api.revoked).toBe(false);
  });

  it('a tab that navigates just after another tab’s redirect, still with the old cookies, renders in place from the grace window', async () => {
    const { proxy } = await load();
    expect((await proxy(nav(expiredPair(), '/products'))).status).toBe(307);
    const late = await proxy(nav(expiredPair(), '/security'));
    expect(isRedirect(late)).toBe(false);
    expect(forwardedCookie(late)).toContain('ow_refresh=rt-1');
    expect(api.calls).toBe(1);
  });
});

describe('proxy 307: ended sessions and API failures are never redirected', () => {
  it('a revoked or expired session: no redirect; cookies cleared in place (the layout sends the owner to sign in), no-store', async () => {
    const { proxy } = await load();
    api.valid.clear();
    const res = await proxy(nav(expiredPair()));
    expect(isRedirect(res)).toBe(false);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.getSetCookie().join('\n')).toMatch(/ow_refresh=;/);
    expect(res.headers.getSetCookie().join('\n')).toMatch(/ow_access=;/);
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0');
    expect(cookieOf(res, HOP)).toBeUndefined(); // no marker was sent, so none is touched
  });

  it('an ended session that still carries the hop marker: the marker is cleared along with the session cookies', async () => {
    const { proxy } = await load();
    api.valid.clear();
    const res = await proxy(nav({ ...expiredPair(), [HOP]: '1' }));
    expect(isRedirect(res)).toBe(false);
    expect(cookieOf(res, HOP)).toMatch(/^ow_refresh_hop=;.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i);
    const left = store(res, { ...expiredPair(), [HOP]: '1' });
    expect(left[HOP]).toBeUndefined();
    expect(left['ow_refresh']).toBeUndefined();
    expect(left['ow_access']).toBeUndefined();
  });

  it('a replayed spent refresh token on its own (no access cookie): the API revokes the family; no redirect, cleared', async () => {
    const { proxy } = await load();
    await proxy(nav(expiredPair())); // the owner rotates rt-0 -> rt-1
    const thief = await proxy(nav({ ow_refresh: 'rt-0' }));
    expect(api.revoked).toBe(true);
    expect(isRedirect(thief)).toBe(false);
    expect(thief.headers.getSetCookie().join('\n')).toMatch(/ow_refresh=;/);
    expect(forwardedCookie(thief) ?? '').not.toContain('rt-1');
  });

  for (const fail of ['network', '5xx', '429'] as const) {
    it(`an unreachable API (${fail}) during a navigation: no redirect, nothing set, the page renders with the cookies it had`, async () => {
      const { proxy } = await load();
      api.fail = fail;
      const res = await proxy(nav(expiredPair()));
      expect(isRedirect(res)).toBe(false);
      expect(rendersPage(res)).toBe(true);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(forwardedCookie(res)).toBeNull();
    });
  }
});

describe('proxy 307: no token outside Set-Cookie', () => {
  it('the redirect carries the tokens ONLY in Set-Cookie: not in Location, not in any other header, nothing logged', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const { proxy } = await load();
    const res = await proxy(nav(expiredPair(), '/products?q=1'));
    expect(res.status).toBe(307);
    const secrets = ['rt-0', 'rt-1', api.issued[0]!];
    for (const [name, value] of res.headers.entries()) {
      // `x-middleware-set-cookie` is Next's internal copy of Set-Cookie for the render; Next filters it out of every response it sends
      // (INTERNAL_HEADERS, next/dist/server/lib/server-ipc/utils.js) — the browser E2E checks the wire has no x-middleware-* header at all
      if (name === 'set-cookie' || name === 'x-middleware-set-cookie') continue;
      for (const s of secrets) expect(value, name).not.toContain(s);
    }
    expect(cookieOf(res, HOP)).toMatch(/^ow_refresh_hop=1;/); // the marker holds no secret
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
