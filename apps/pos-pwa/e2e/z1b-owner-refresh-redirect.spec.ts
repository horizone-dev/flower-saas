import { readFileSync } from 'node:fs';
import {
  expect,
  test,
  type BrowserContext,
  type Page,
  type Request,
  type Response,
} from '@playwright/test';

/**
 * OWNER WEB 307 rotate-before-render, in a real browser against the REAL API (follow-up to C-2, see apps/owner-web/src/lib/refresh-redirect.ts).
 * When a page NAVIGATION needs a refresh, the proxy rotates the session and answers 307 to the same path and query with the new cookies, so the
 * browser holds them before the page — or any request the page makes — exists.
 *
 * Proves: the 307 (same path + query, path-only Location, no-store, rotated HttpOnly cookies, no internal header, no token outside Set-Cookie);
 * the follow-up document, a request the page itself makes after it rendered, and every other later request of that page whose Cookie header
 * Playwright reports carry only the new refresh cookie (Playwright reports none for a request the browser answered from its cache, so a
 * request without one must be a static resource that loaded successfully); inside the hop marker's 20 seconds a second refresh happens in
 * place and clears the marker, after which navigations are redirected again; one redirect per navigation even when the browser does not store
 * the redirect's cookies (no loop: the page renders in place); tabs navigating together share one rotation, at least one is redirected, and
 * the family survives; an ended session is never redirected to itself (the owner is sent to sign in); and a protocol-relative URL never
 * leaves the origin — Next itself 308-normalises it before the proxy runs, so that test proves Next's behaviour plus a same-origin 307
 * (Chromium turns a backslash into `/` before sending, so the backslash case is the same request). The proxy's own destination check is
 * unit-tested.
 * (An unreachable API cannot be produced from the browser here — the API runs inside the rehearsal process; the unit tests cover it.)
 *
 * Uses the password-only second owner and runs after z1-owner-session-refresh and before z2-owner-mfa-enrol (which enrols that owner).
 */
const creds = JSON.parse(readFileSync(process.env['E2E_CREDS_FILE']!, 'utf8')) as {
  slug: string;
  owner2: { email: string; password: string };
};
const OWNER = process.env['OWNER_BASE_URL'] ?? 'http://localhost:3400';

async function signIn(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Workspace').fill(creds.slug);
  await page.getByLabel('Email').fill(creds.owner2.email);
  await page.getByLabel('Password').fill(creds.owner2.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/products$/);
  await page.waitForLoadState('networkidle');
}

/**
 * Let every open page finish loading — in production Next's router prefetches the visible Links after hydration — so that no request still
 * in flight picks up an expired access cookie and refreshes the session in place before the navigation under test.
 */
async function settle(ctx: BrowserContext): Promise<void> {
  for (const p of ctx.pages()) await p.waitForLoadState('networkidle');
}

async function jar(ctx: BrowserContext) {
  const all = await ctx.cookies(OWNER);
  return {
    access: all.find((c) => c.name === 'ow_access'),
    refresh: all.find((c) => c.name === 'ow_refresh'),
    hop: all.find((c) => c.name === 'ow_refresh_hop'),
    all,
  };
}

/** what the browser holds once 10 minutes have passed: the same access cookie with its `exp` in the past (the proxy reads only `exp`) */
async function expireAccess(ctx: BrowserContext): Promise<void> {
  await settle(ctx);
  const { access } = await jar(ctx);
  const [h, p, sig] = access!.value.split('.');
  const payload = JSON.parse(Buffer.from(p!, 'base64url').toString('utf8')) as { exp: number };
  payload.exp = Math.floor(Date.now() / 1000) - 120;
  const expired = `${h}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
  await ctx.addCookies([
    { name: 'ow_access', value: expired, url: OWNER, httpOnly: true, sameSite: 'Lax' },
  ]);
}

/** the refresh token a request carried in its Cookie header; `null` when the browser reports no Cookie header at all */
async function sentRefresh(r: Request): Promise<string | undefined | null> {
  const header = await r.headerValue('cookie');
  if (header === null) return null;
  return header
    .split(/;\s*/)
    .find((c) => c.startsWith('ow_refresh='))
    ?.slice('ow_refresh='.length);
}

/** the refresh token a response sets (its `ow_refresh` Set-Cookie value), or undefined */
async function setRefresh(r: Response): Promise<string | undefined> {
  const header = (await r.allHeaders())['set-cookie'] ?? '';
  return /(?:^|\n)ow_refresh=([^;]*)/.exec(header)?.[1];
}

/** resource types a browser may answer from its own cache (Playwright then reports no Cookie header for the request) */
const CACHEABLE = new Set(['script', 'stylesheet', 'image', 'font', 'media', 'manifest']);

/** the chain of document responses that led to `final` (first → last) */
async function documentChain(final: Response): Promise<Response[]> {
  const chain: Response[] = [final];
  for (let r = final.request().redirectedFrom(); r; r = r.redirectedFrom()) {
    const resp = await r.response();
    if (resp) chain.unshift(resp);
  }
  return chain;
}

test.use({ baseURL: OWNER, ignoreHTTPSErrors: true });
test.describe.configure({ mode: 'serial' });

test('a navigation with an expired access token is rotated on a 307 to the same URL, and the page and all its requests carry only the new cookies', async ({
  page,
  context,
}) => {
  await signIn(page);
  await expireAccess(context);
  const before = await jar(context);

  const requests: Request[] = [];
  page.on('request', (r) => {
    if (r.url().startsWith(OWNER)) requests.push(r);
  });
  const path = '/products?q=rose&sort=name';
  const final = (await page.goto(path))!;
  const hoppedAt = Date.now();
  await page.waitForLoadState('networkidle');
  await expect(page).toHaveURL(`${OWNER}${path}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  expect(final.status()).toBe(200);

  const chain = await documentChain(final);
  expect(chain.map((r) => r.status())).toEqual([307, 200]); // exactly one hop
  const hop = chain[0]!;
  const h = await hop.allHeaders();
  expect(h['location']).toBe(path); // path-only, same path and query
  expect(h['cache-control']).toBe('private, no-store, max-age=0');
  expect(Object.keys(h).filter((k) => k.startsWith('x-middleware'))).toEqual([]);
  const setCookie = h['set-cookie'] ?? '';
  expect(setCookie).toMatch(/(^|\n)ow_access=[^;]+;.*HttpOnly/i);
  expect(setCookie).toMatch(/(^|\n)ow_refresh=[^;]+;.*HttpOnly/i);
  expect(setCookie).toMatch(/(^|\n)ow_refresh_hop=1;.*HttpOnly/i);

  const after = await jar(context);
  expect(after.refresh?.value).toBeTruthy();
  expect(after.refresh?.value).not.toBe(before.refresh?.value); // rotated
  expect(after.access?.value).not.toBe(before.access?.value);
  expect(after.refresh?.httpOnly).toBe(true);
  // no token outside Set-Cookie: not in the Location, not in any other header
  for (const [name, value] of Object.entries(h)) {
    if (name === 'set-cookie') continue;
    for (const secret of [before.refresh!.value, after.refresh!.value, after.access!.value])
      expect(value, name).not.toContain(secret);
  }

  // the request that rendered the page, and every request after it, carried the NEW refresh token — never the spent one
  const hopIndex = requests.indexOf(hop.request());
  expect(hopIndex).toBeGreaterThanOrEqual(0);
  expect(await sentRefresh(hop.request())).toBe(before.refresh!.value);
  const later = requests.slice(hopIndex + 1);
  expect(later.length).toBeGreaterThan(1); // the follow-up document plus the page's own requests
  expect(later[0]).toBe(final.request());
  // the follow-up document itself: never skipped — it must report its Cookie header, and that header must hold the new token
  expect(await sentRefresh(final.request())).toBe(after.refresh!.value);
  // and a request the page itself makes once rendered (same-origin, credentials included, never cached): it must not depend on what else the
  // page happened to load
  const probeUrl = `${OWNER}/products?cookie-probe=1`;
  const probeSent = page.waitForRequest((r) => r.url() === probeUrl);
  await page.evaluate(async (u) => {
    await fetch(u, { credentials: 'same-origin', cache: 'no-store' });
  }, probeUrl);
  const probe = await probeSent;
  expect(requests).toContain(probe);
  expect(await sentRefresh(probe)).toBe(after.refresh!.value);
  let checked = 0;
  const noCookieHeader: string[] = [];
  for (const r of requests.slice(hopIndex + 1)) {
    const sent = await sentRefresh(r);
    if (sent === null) {
      // Playwright reports no Cookie header for a request the browser answered from its own cache (and for one that failed): accept that
      // only for a static resource that loaded successfully
      expect(CACHEABLE.has(r.resourceType()), `${r.resourceType()} ${r.url()}`).toBe(true);
      expect(r.failure(), r.url()).toBeNull();
      expect(await r.response(), r.url()).not.toBeNull();
      noCookieHeader.push(r.url());
      continue;
    }
    expect(sent, r.url()).toBe(after.refresh!.value); // a request that sent cookies sent the NEW refresh token
    if (r !== final.request()) checked += 1;
  }
  expect(checked).toBeGreaterThanOrEqual(1); // at least the probe, besides the follow-up document
  test.info().annotations.push({
    type: 'cookie-check',
    description: `follow-up document + ${checked} later request(s) checked; ${noCookieHeader.length} static request(s) reported no Cookie header`,
  });

  // the hop marker lives 20 s and nothing has cleared it yet: a second refresh inside that window happens IN PLACE (guard 1), not by redirect
  expect(after.hop?.value).toBe('1');
  await expireAccess(context);
  // checked right before the request, so that a slow run shows up as a timing overrun, not as a proxy regression
  expect(
    (await jar(context)).hop?.value,
    `hop marker still alive ${Date.now() - hoppedAt} ms after the redirect (Max-Age 20 s)`,
  ).toBe('1');
  const inPlace = (await page.goto('/security'))!;
  await expect(page).toHaveURL(/\/security$/);
  expect((await documentChain(inPlace)).map((r) => r.status())).toEqual([200]);
  const second = await jar(context);
  expect(await setRefresh(inPlace)).toBe(second.refresh?.value); // rotated in place: the family survived the first rotation
  expect(second.refresh?.value).not.toBe(after.refresh!.value);
  expect(second.hop).toBeUndefined(); // that in-place refresh cleared the marker

  // with the marker gone, the next navigation that needs a refresh is redirected again
  await expireAccess(context);
  const again = (await page.goto('/products'))!;
  await expect(page).toHaveURL(/\/products$/);
  expect((await documentChain(again)).map((r) => r.status())).toEqual([307, 200]);
  expect((await jar(context)).refresh?.value).not.toBe(second.refresh!.value);
});

test('a browser that does NOT store the redirect’s cookies is not looped: one redirect, then the page renders in place', async ({
  page,
  context,
}) => {
  await signIn(page);
  await expireAccess(context);
  const old = (await jar(context)).all;
  const oldRefresh = old.find((c) => c.name === 'ow_refresh')!.value;
  const path = '/products?loop=1';
  const navigations: Request[] = [];
  page.on('request', (r) => {
    if (r.isNavigationRequest() && r.url() === `${OWNER}${path}`) navigations.push(r);
  });
  // Playwright calls a route handler only for the FIRST url of a redirect chain; the follow-up goes straight to the server
  let intercepted = false;
  let hopLocation: string | undefined;
  const isLoopPage = (u: URL) =>
    u.origin === OWNER && u.pathname === '/products' && u.searchParams.get('loop') === '1';
  await page.route(isLoopPage, async (route) => {
    if (intercepted) return route.continue();
    intercepted = true;
    // let the real proxy answer, then behave like a browser that dropped every Set-Cookie of that 307. Chromium adds Sec-Fetch-* in its
    // network stack after interception, so the replay states the values a real navigation sends (the first test checks them on the wire).
    const res = await route.fetch({
      maxRedirects: 0,
      headers: {
        ...(await route.request().allHeaders()),
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'sec-fetch-site': 'none',
        'sec-fetch-user': '?1',
      },
    });
    hopLocation = res.headers()['location'];
    await context.clearCookies();
    await context.addCookies(old);
    const headers = { ...res.headers() };
    delete headers['set-cookie'];
    await route.fulfill({ status: res.status(), headers });
  });
  await page.goto(path);
  expect(hopLocation).toBe(path); // the intercepted answer WAS the proxy's hop
  await expect(page).toHaveURL(`${OWNER}${path}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  expect(navigations).toHaveLength(2); // the hop and ONE follow-up: no loop
  // the follow-up really came back with the dropped (old) cookies (a missing Cookie header reads as null and fails)
  expect(await sentRefresh(navigations[1]!)).toBe(oldRefresh);
  const follow = await navigations[1]!.response();
  expect(follow?.status()).toBe(200); // rendered in place from the grace window, not redirected again
  // and the in-place render delivered the rotated cookies: the session is intact
  expect((await jar(context)).refresh?.value).not.toBe(oldRefresh);
  await page.unroute(isLoopPage);
  await expireAccess(context);
  await page.goto('/security');
  await expect(page).toHaveURL(/\/security$/);
});

test('several tabs navigating at once share one rotation: at least one is redirected, each renders, and the family survives', async ({
  page,
  context,
}) => {
  await signIn(page);
  await expireAccess(context);
  const before = (await jar(context)).refresh!.value;
  const tabs = await Promise.all([1, 2, 3, 4].map(() => context.newPage()));
  const paths = ['/products', '/security', '/products?tab=3', '/security?tab=4'];
  const finals = await Promise.all(tabs.map((t, i) => t.goto(paths[i]!)));
  let redirected = 0;
  const issued = new Set<string>();
  const alreadyNew: Request[] = [];
  for (const [i, t] of tabs.entries()) {
    await expect(t).toHaveURL(`${OWNER}${paths[i]}`);
    const chain = await documentChain(finals[i]!);
    const statuses = chain.map((r) => r.status());
    // a tab that rotated or joined the rotation is redirected once; one that came after the rotation settled renders in place — from the
    // grace window if it still sent the old cookies, or untouched if the browser had already stored another tab's new ones
    expect([[307, 200], [200]], `${paths[i]}: ${statuses.join(',')}`).toContainEqual(statuses);
    if (statuses[0] === 307) {
      redirected += 1;
      expect(chain[0]!.headers()['location'], paths[i]).toBe(paths[i]);
    }
    const set = await setRefresh(chain[0]!);
    if (set) issued.add(set);
    else alreadyNew.push(chain[0]!.request()); // no refresh at all: it must have SENT the new token (checked below)
  }
  expect(redirected).toBeGreaterThanOrEqual(1); // fails if every tab were refreshed in place
  expect(issued.size).toBe(1); // ONE rotation: every tab that was refreshed got the same new refresh token
  const shared = [...issued][0]!;
  expect(shared).not.toBe(before);
  expect((await jar(context)).refresh?.value).toBe(shared);
  for (const r of alreadyNew) expect(await sentRefresh(r), r.url()).toBe(shared);
  await Promise.all(tabs.map((t) => t.close()));
  // one more rotation still works: no tab presented a spent token (redirected or in place, depending on the hop marker's 20 s)
  await expireAccess(context);
  const last = (await page.goto('/products'))!;
  await expect(page).toHaveURL(/\/products$/);
  expect(last.status()).toBe(200);
  const after = (await jar(context)).refresh?.value;
  expect(after).toBeTruthy();
  expect(after).not.toBe(shared);
});

test('an ended session is never redirected to itself: the owner is sent to sign in and the cookies are gone', async ({
  page,
  context,
  browser,
}) => {
  await signIn(page);
  const spent = (await jar(context)).refresh!.value;
  await expireAccess(context);
  await page.goto('/products'); // rotates: `spent` is now a used token
  expect((await jar(context)).refresh?.value).not.toBe(spent);

  // someone replays the spent refresh token on its own: the API's reuse detection revokes the family; no redirect helps them
  const thief = await browser.newContext({ baseURL: OWNER });
  await thief.addCookies([
    { name: 'ow_refresh', value: spent, url: OWNER, httpOnly: true, sameSite: 'Lax' },
  ]);
  const tp = await thief.newPage();
  const tFinal = (await tp.goto('/products'))!;
  await expect(tp).toHaveURL(/\/login$/);
  for (const r of await documentChain(tFinal))
    expect(r.headers()['location'] ?? '', 'never back to the same page').not.toBe('/products');
  await thief.close();

  // the owner's own (newer) refresh token died with the family: their next navigation is not redirected to itself either
  await expireAccess(context);
  const final = (await page.goto('/security'))!;
  await expect(page).toHaveURL(/\/login$/);
  for (const r of await documentChain(final))
    expect(r.headers()['location'] ?? '', 'never back to the same page').not.toBe('/security');
  const left = await jar(context);
  expect(left.refresh).toBeUndefined();
  expect(left.access).toBeUndefined();
});

// Next 16 itself answers any path containing `//` or `\` with a 308 to the slash-normalised path BEFORE the proxy runs (resolve-routes.js),
// so the proxy only ever sees `/evil.example/products`: a safe same-origin path. This proves the whole stack keeps such a URL on the origin.
// Chromium turns a backslash in an http(s) URL into `/` before sending, so the backslash iteration sends the same `//evil.example/products`
// request: it covers the browser's conversion, not Next's own `\` branch. The proxy's refusal of these destinations (`sameOriginTarget`) is
// covered by the unit tests, not here.
test('a protocol-relative URL never leaves the origin, nor does a backslash one (Next normalises it first)', async ({
  page,
  context,
}) => {
  await signIn(page);
  const offsite: string[] = [];
  await context.route(
    (url) => url.hostname === 'evil.example',
    async (route) => {
      offsite.push(route.request().url());
      await route.abort();
    },
  );
  for (const raw of [`${OWNER}//evil.example/products`, `${OWNER}/\\evil.example/products`]) {
    await expireAccess(context);
    const resp = await page.goto(raw).catch(() => null);
    expect(new URL(page.url()).origin, raw).toBe(OWNER);
    const chain = resp ? await documentChain(resp) : [];
    expect(chain[0]?.status(), `${raw}: Next's own normalisation answers first`).toBe(308);
    for (const r of chain) {
      const loc = r.headers()['location'];
      if (loc) expect(new URL(loc, OWNER).origin, raw).toBe(OWNER);
    }
  }
  expect(offsite).toEqual([]);
});
