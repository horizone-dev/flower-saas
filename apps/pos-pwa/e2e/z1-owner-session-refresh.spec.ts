import { readFileSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

/**
 * OWNER WEB session refresh (C-2), in a real browser against the REAL API: the access token lives 10 minutes, so the Owner Web proxy rotates it
 * with the refresh cookie before a page or server action runs. A missing access cookie (what an expired one turns into for the proxy) makes the
 * proxy refresh, and so does an access cookie whose `exp` has passed — so deleting `ow_access`, or moving its `exp` into the past, exercises the
 * real rotation without waiting 10 minutes.
 *
 * Proves: the page renders after a real rotation and the browser holds a NEW refresh cookie (HttpOnly); several tabs loading at once share one
 * rotation (the family survives: a second parallel rotation would have presented a spent token and revoked it); and someone who replays a
 * SPENT refresh token on its own is NOT helped by the proxy — the API's reuse detection kills the family's refresh tokens, their browser is
 * cleared and sent to sign in, and the owner's next refresh fails too. (It does not end the owner's current access token early: that stays
 * valid until it expires — an API-side property this spec does not change.)
 *
 * Uses the password-only second owner and runs before z2-owner-mfa-enrol (which enrols that owner and signs in afresh).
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
}

async function sessionCookies(ctx: BrowserContext) {
  const all = await ctx.cookies(OWNER);
  return {
    access: all.find((c) => c.name === 'ow_access'),
    refresh: all.find((c) => c.name === 'ow_refresh'),
  };
}

/** the access cookie disappears (as when it is missing or expired for the proxy); the refresh cookie stays */
async function dropAccess(ctx: BrowserContext): Promise<void> {
  await ctx.clearCookies({ name: 'ow_access' });
  expect((await sessionCookies(ctx)).access).toBeUndefined();
}

/**
 * What a browser really holds once 10 minutes have passed: the SAME access cookie, now expired. The proxy reads only its `exp` (it never trusts
 * it — the API checks the signature), so an `exp` in the past is enough to make the proxy refresh; the cookie itself stays in place.
 */
async function expireAccess(ctx: BrowserContext): Promise<void> {
  const { access } = await sessionCookies(ctx);
  const [h, p, sig] = access!.value.split('.');
  const payload = JSON.parse(Buffer.from(p!, 'base64url').toString('utf8')) as { exp: number };
  payload.exp = Math.floor(Date.now() / 1000) - 120;
  const expired = `${h}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
  await ctx.addCookies([
    { name: 'ow_access', value: expired, url: OWNER, httpOnly: true, sameSite: 'Lax' },
  ]);
}

test.use({ baseURL: OWNER, ignoreHTTPSErrors: true });
test.describe.configure({ mode: 'serial' });

test('the proxy refreshes a missing / expired access token against the real API; tabs share one rotation; a replayed spent token is revoked', async ({
  page,
  context,
  browser,
}) => {
  await signIn(page);
  const first = await sessionCookies(context);
  expect(first.access?.value).toBeTruthy();
  expect(first.refresh?.value).toBeTruthy();

  // 1. one page load without an access cookie: the proxy rotates, the page renders (no trip to /login), new cookies are stored
  await dropAccess(context);
  await page.goto('/products');
  await expect(page).toHaveURL(/\/products$/);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const second = await sessionCookies(context);
  expect(second.access?.value).toBeTruthy();
  expect(second.refresh?.value).toBeTruthy();
  expect(second.refresh?.value).not.toBe(first.refresh?.value); // rotated
  expect(second.refresh?.httpOnly).toBe(true);
  expect(second.access?.httpOnly).toBe(true);

  // 2. four tabs load at once with the same EXPIRED access cookie: they must share ONE rotation (and any late tab reuses it)
  await expireAccess(context);
  const tabs = await Promise.all([1, 2, 3, 4].map(() => context.newPage()));
  // pages a password-only owner can open (the organisation-list pages ask for an authenticator step-up — a separate, unchanged API rule)
  const paths = ['/products', '/security', '/products', '/security'];
  await Promise.all(tabs.map((t, i) => t.goto(paths[i]!)));
  for (const [i, t] of tabs.entries()) await expect(t).toHaveURL(new RegExp(`${paths[i]}$`));
  const third = await sessionCookies(context);
  expect(third.refresh?.value).not.toBe(second.refresh?.value);
  // the family survived: one more rotation still works (a second parallel rotation would have revoked it)
  await expireAccess(context);
  await page.goto('/security');
  await expect(page).toHaveURL(/\/security$/);
  const fourth = await sessionCookies(context);
  await Promise.all(tabs.map((t) => t.close()));

  // 3. someone replays a SPENT refresh token on its own (no access cookie): the proxy does not hand them the session …
  const thief = await browser.newContext({ baseURL: OWNER });
  await thief.addCookies([
    {
      name: 'ow_refresh',
      value: second.refresh!.value,
      url: OWNER,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  const tp = await thief.newPage();
  await tp.goto('/products');
  await expect(tp).toHaveURL(/\/login$/);
  expect((await sessionCookies(thief)).refresh).toBeUndefined();
  await thief.close();

  // … and the API's reuse detection killed the family's refresh tokens, so the owner's own (newer) one is dead too: their next refresh fails
  expect(fourth.refresh?.value).not.toBe(third.refresh?.value);
  await expireAccess(context);
  await page.goto('/products');
  await expect(page).toHaveURL(/\/login$/);
  expect((await sessionCookies(context)).refresh).toBeUndefined();
});
