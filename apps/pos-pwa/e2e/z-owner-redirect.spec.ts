import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page, type Response } from '@playwright/test';

/**
 * OWNER WEB "come back afterwards" redirects (SEC-OR-1). The step-up screen and the company picker send the owner on to `next` after the server
 * action succeeds. A crafted link such as `/step-up?next=%2F%09%2Fevil.example` used to pass the raw `next` check (a TAB between the two slashes)
 * and then resolve, in the browser, to https://evil.example/. Here, in a real browser against the real server: every hostile `next` lands on
 * /products (or on a percent-encoded path that stays on Owner Web), no request ever reaches evil.example, the server's redirect header is
 * exactly the safe value, the same holds with JavaScript DISABLED (the server's own 303), and every legitimate target still works.
 */
const creds = JSON.parse(readFileSync(process.env['E2E_CREDS_FILE']!, 'utf8')) as {
  slug: string;
  companyId: string;
  owner: { email: string; password: string; totpSecret: string };
};
const OWNER = 'http://localhost:3400';

/** RFC 6238 TOTP (SHA-1, 30 s, 6 digits) — the same code an authenticator app would show */
function totp(secretBase32: string, at: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secretBase32.replace(/=+$/, ''))
    bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac('sha1', key).update(counter).digest();
  const off = h[h.length - 1]! & 0xf;
  const n = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(n % 1_000_000).padStart(6, '0');
}
/**
 * A code from a 30-second window that nothing has used yet: never the window this file started in (an earlier spec may have used it) and never
 * one this file already used, with at least 3 s left so it is not refused at the window boundary. This spec must not depend on the server
 * accepting a replayed code (it currently does: a separate, open finding).
 */
let lastWindow = Number.MAX_SAFE_INTEGER; // set when the spec starts (beforeAll), never at module load
async function freshCode(): Promise<string> {
  await expect
    .poll(
      () => {
        const now = Date.now();
        return Math.floor(now / 30_000) > lastWindow && 30_000 - (now % 30_000) >= 3_000;
      },
      { message: 'waiting for an unused authenticator window', timeout: 70_000, intervals: [250] },
    )
    .toBe(true);
  const now = Date.now();
  lastWindow = Math.floor(now / 30_000);
  return totp(creds.owner.totpSecret, now);
}

/** every request a context makes to evil.example (it must stay empty: the browser never leaves Owner Web) */
const evilHits: string[] = [];
async function blockEvil(ctx: BrowserContext): Promise<void> {
  await ctx.route(
    (url) => url.hostname === 'evil.example' || url.hostname.endsWith('.evil.example'),
    async (route) => {
      evilHits.push(route.request().url());
      await route.abort();
    },
  );
}
const isActionPost = (pathname: string) => (r: Response) =>
  r.request().method() === 'POST' && new URL(r.url()).pathname === pathname;

test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000); // a code may have to wait for the next 30-second window

let ctx: BrowserContext;
let o: Page;
/** server-built targets read from the real pages (filled in once a company is chosen) */
const real = { stock: '', product: '', customer: '' };

test.beforeAll(async ({ browser }) => {
  // the window this spec starts in may already have been used by an earlier spec: the first code must come from a later one
  lastWindow = Math.floor(Date.now() / 30_000);
  ctx = await browser.newContext({ baseURL: OWNER });
  await blockEvil(ctx);
  o = await ctx.newPage();
  await o.goto('/login');
  await o.getByLabel('Workspace').fill(creds.slug);
  await o.getByLabel('Email').fill(creds.owner.email);
  await o.getByLabel('Password').fill(creds.owner.password);
  await o.getByLabel('Authenticator code (if enabled)').fill(await freshCode());
  await o.getByRole('button', { name: 'Sign in' }).click();
  await expect(o).toHaveURL(`${OWNER}/products`);
});

test.afterAll(async () => {
  // sign out: the server session is revoked, so this spec leaves no extra owner session behind. Written so that a failure in beforeAll is
  // reported as itself (never hidden by a TypeError here) and the context is always closed.
  if (!ctx) return;
  try {
    if (o) {
      await o.goto('/products');
      const signOut = o.getByRole('button', { name: 'Sign out' });
      if (await signOut.isVisible()) {
        await signOut.click();
        await expect(o).toHaveURL(/\/login$/);
      }
    }
  } finally {
    await ctx.close();
  }
});

/**
 * With JavaScript on, wait until React has attached to the element before clicking, so the click is a real fetch server action (status 200 +
 * x-action-redirect) and never a native form post made before hydration. Not called in the JavaScript-disabled context.
 */
async function hydrated(page: Page, selector: string): Promise<void> {
  await page.waitForFunction((sel) => {
    const el = document.querySelector(sel);
    return !!el && Object.keys(el).some((k) => k.startsWith('__reactFiber$'));
  }, selector);
}

/** open the step-up screen with a hostile or legitimate next, confirm with a fresh code, and return the server's redirect header */
async function stepUp(page: Page, next: string, js = true): Promise<Response> {
  await page.goto(`/step-up?next=${encodeURIComponent(next)}`);
  await expect(page.getByRole('heading', { name: 'Confirm it is you' })).toBeVisible();
  // the crafted value really is in the form (so a pass below is not vacuous)
  await expect(page.locator('input[type="hidden"][name="next"]')).toHaveValue(next);
  if (js) await hydrated(page, 'form:has(input[name="next"]) button[type="submit"]');
  await page.getByLabel('Authenticator code').fill(await freshCode());
  const [res] = await Promise.all([
    page.waitForResponse(isActionPost('/step-up')),
    page.getByRole('button', { name: 'Confirm' }).click(),
  ]);
  return res;
}
/** open the company picker with a next, choose the test company, and return the server action's response */
async function pickCompany(page: Page, next: string, js = true): Promise<Response> {
  await page.goto(`/company?next=${encodeURIComponent(next)}`);
  const use = page.getByTestId(`use-company-${creds.companyId}`);
  await expect(use).toBeVisible(); // the picker opens only with a fresh step-up
  await expect(page.locator('form', { has: use }).locator('input[name="next"]')).toHaveValue(next);
  if (js) await hydrated(page, `[data-testid="use-company-${creds.companyId}"]`);
  const [res] = await Promise.all([page.waitForResponse(isActionPost('/company')), use.click()]);
  return res;
}

test('step-up (JavaScript on): the reported TAB link lands on /products and never reaches evil.example', async () => {
  const res = await stepUp(o, '/\t/evil.example');
  expect(res.headers()['x-action-redirect']).toBe('/products;push');
  await expect(o).toHaveURL(`${OWNER}/products`);
  await expect(o.getByRole('heading', { name: 'Confirm it is you' })).toHaveCount(0);
  expect(evilHits).toEqual([]);
});

test('company picker (JavaScript on): hostile next values stay on Owner Web; the server sends only safe, header-valid targets', async () => {
  const hostile: [string, string][] = [
    ['/\t/evil.example', '/products'], // the reported bypass
    ['//evil.example', '/products'],
    ['https://evil.example/', '/products'],
    ['/a/..//evil.example', '/products'], // dot segments that resolve to //
    ['/products/%2e%2e//evil.example', '/products'], // encoded dot segments
    ['/stock\n', '/products'], // REJECTED, not normalised to /stock (it was an HTTP 500: Node refuses LF in a header)
    ['/／/evil.example', '/%EF%BC%8F/evil.example'], // fullwidth solidus: was an HTTP 500, now percent-encoded and internal
    ['/محل', '/%D9%85%D8%AD%D9%84'], // non-Latin: was an HTTP 500, now percent-encoded and internal
  ];
  for (const [next, expected] of hostile) {
    const res = await pickCompany(o, next);
    expect(res.status(), `status for next=${JSON.stringify(next)}`).toBe(200);
    expect(res.headers()['x-action-redirect'], `header for next=${JSON.stringify(next)}`).toBe(
      `${expected};push`,
    );
    await expect(o).toHaveURL(`${OWNER}${expected}`);
  }
  expect(evilHits).toEqual([]);
});

test('company picker (JavaScript on): every legitimate target is kept exactly — paths, queries, fragments, trailing slash', async () => {
  // real server-built targets: the stock page's own "back" value and the first product / customer links
  await o.goto('/stock');
  real.stock = (await o.locator('input[name="back"]').first().getAttribute('value')) ?? '';
  expect(real.stock).toMatch(/^\/stock\?branch=[0-9a-f-]{36}$/);
  await o.goto('/products');
  real.product = (await o.locator('a[href^="/products/"]').first().getAttribute('href')) ?? '';
  expect(real.product).toMatch(/^\/products\/[0-9a-f-]{36}$/);
  await o.goto('/customers');
  real.customer = (await o.getByTestId('customer-link').first().getAttribute('href')) ?? '';
  expect(real.customer).toMatch(/^\/customers\/[0-9a-f-]{36}$/);

  const legitimate: [string, string | RegExp][] = [
    [real.stock, `${OWNER}${real.stock}`],
    [real.product, `${OWNER}${real.product}`],
    [real.customer, `${OWNER}${real.customer}`],
    ['/customers', `${OWNER}/customers`],
    ['/receivables', `${OWNER}/receivables`],
    ['/reports', `${OWNER}/reports`],
    ['/reports#summary', `${OWNER}/reports#summary`], // a fragment survives
    ['/setup?step=2', `${OWNER}/setup?step=2`], // the wizard's target shape (its page is not part of PR #44, so this URL is a 404 here)
    ['/products/', /\/products\/?$/], // the server keeps the trailing slash; the client lands on /products/ (soft navigation) or /products (Next's 308 on a full load)
  ];
  for (const [next, url] of legitimate) {
    const res = await pickCompany(o, next);
    expect(res.headers()['x-action-redirect'], `header for next=${next}`).toBe(`${next};push`);
    await expect(o).toHaveURL(url);
  }
  expect(evilHits).toEqual([]);
});

test('JavaScript DISABLED: the server itself answers 303 with a safe Location (no client-side protection involved)', async ({
  browser,
}) => {
  const noJs = await browser.newContext({
    baseURL: OWNER,
    javaScriptEnabled: false,
    storageState: await ctx.storageState(), // the same signed-in, stepped-up owner session
  });
  await blockEvil(noJs);
  const p = await noJs.newPage();
  try {
    // company picker: hostile, then legitimate
    let res = await pickCompany(p, '/\t/evil.example', false);
    expect(res.status()).toBe(303);
    expect(res.headers()['location']).toBe('/products');
    await expect(p).toHaveURL(`${OWNER}/products`);

    res = await pickCompany(p, real.stock, false);
    expect(res.status()).toBe(303);
    expect(res.headers()['location']).toBe(real.stock);
    await expect(p).toHaveURL(`${OWNER}${real.stock}`);

    // step-up screen: hostile (a real form post, no JavaScript)
    res = await stepUp(p, '/\t/evil.example', false);
    expect(res.status()).toBe(303);
    expect(res.headers()['location']).toBe('/products');
    await expect(p).toHaveURL(`${OWNER}/products`);
    expect(evilHits).toEqual([]);
  } finally {
    await noJs.close();
  }
});

test('step-up (JavaScript on): a legitimate next returns the owner to exactly that page', async () => {
  const res = await stepUp(o, real.stock);
  expect(res.headers()['x-action-redirect']).toBe(`${real.stock};push`);
  await expect(o).toHaveURL(`${OWNER}${real.stock}`);
  expect(evilHits).toEqual([]);
});
