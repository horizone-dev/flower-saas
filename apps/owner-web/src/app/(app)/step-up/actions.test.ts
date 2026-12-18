import { readFileSync } from 'node:fs';
import { validateHeaderValue } from 'node:http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiModule from '@/lib/api';

/**
 * The step-up server action returns the owner to `next` only through the shared `safeInternalPath` helper. `redirect()` is replaced by a stub
 * that throws like Next's own (Next implements redirect by throwing), so the test sees the exact target the server would send in its
 * `x-action-redirect` header (JavaScript) or its `303 Location` header (no JavaScript). Only the API call is stubbed; the helper is real.
 */
const h = vi.hoisted(() => ({ stepUp: vi.fn<(code: string) => Promise<void>>() }));
vi.mock('next/navigation', () => ({
  redirect: (url: string): never => {
    throw Object.assign(new Error('NEXT_REDIRECT'), {
      digest: `NEXT_REDIRECT;push;${url};307;`,
      url,
    });
  },
}));
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof ApiModule>()),
  serverApi: () => ({ stepUp: h.stepUp }),
}));

import { ApiError } from '@/lib/api';
import { stepUpAction } from './actions';

const CODE = '123456';
const UUID = '0b6e6951-4311-4f73-a423-649861733671';

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
}
/** run the action and return where it redirected (or fail if it returned instead) */
async function redirectedTo(fields: Record<string, string>): Promise<string> {
  try {
    const result = await stepUpAction(undefined, form(fields));
    throw new Error(`expected a redirect, the action returned ${JSON.stringify(result)}`);
  } catch (err) {
    const url = (err as { url?: unknown }).url;
    if (typeof url !== 'string') throw err;
    return url;
  }
}

beforeEach(() => {
  h.stepUp.mockReset();
  h.stepUp.mockResolvedValue(undefined);
});

describe('stepUpAction: a hostile next never leaves Owner Web', () => {
  const hostile: [string, string, string][] = [
    ['TAB (the reported bypass)', '/\t/evil.example', '/products'],
    ['protocol-relative', '//evil.example', '/products'],
    ['LF', '/\n/evil.example', '/products'],
    ['CR', '/\r/evil.example', '/products'],
    ['CRLF header injection', '/products\r\nSet-Cookie: x=1', '/products'],
    ['NUL', '/\u0000/evil.example', '/products'],
    ['VT', '/\u000b/evil.example', '/products'],
    ['DEL', '/\u007f/evil.example', '/products'],
    ['backslash', '/\\evil.example', '/products'],
    ['absolute URL', 'https://evil.example/', '/products'],
    ['javascript:', 'javascript:alert(1)', '/products'],
    ['data:', 'data:text/html,x', '/products'],
    ['dot-segment traversal', '/a/..//evil.example', '/products'],
    ['encoded dot-segment traversal', '/products/%2e%2e//evil.example', '/products'],
    ['malformed percent', '/%zz', '/products'],
    // FormData stores USVStrings: an unpaired surrogate is already U+FFFD when the action reads it (the helper itself rejects a raw one)
    ['lone surrogate (FormData turns it into U+FFFD)', '/\ud800', '/%EF%BF%BD'],
    ['over-length', `/${'a'.repeat(2048)}`, '/products'],
    [
      'fullwidth solidus (percent-encoded, stays internal)',
      '/／/evil.example',
      '/%EF%BC%8F/evil.example',
    ],
    ['encoded TAB (inert, stays internal)', '/%09/evil.example', '/%09/evil.example'],
  ];
  it.each(hostile)('%s', async (_label, next, expected) => {
    const to = await redirectedTo({ code: CODE, next });
    expect(to).toBe(expected);
    expect(() => validateHeaderValue('Location', to)).not.toThrow();
    expect(() => validateHeaderValue('x-action-redirect', `${to};push`)).not.toThrow();
    expect(h.stepUp).toHaveBeenCalledWith(CODE);
  });
  it('a missing next falls back to /products', async () => {
    expect(await redirectedTo({ code: CODE })).toBe('/products');
  });
});

describe('stepUpAction: legitimate targets are kept exactly', () => {
  const legitimate = [
    '/products',
    `/products/${UUID}`,
    '/company',
    `/customers/${UUID}`,
    `/stock?branch=${UUID}`,
    '/receivables',
    '/reports',
    '/setup?step=2',
    '/setup?step=6&ok=Till%20POS-02%20added.',
    '/products/',
    '/reports?from=2026-12-01#summary',
  ];
  it.each(legitimate)('%s', async (next) => {
    expect(await redirectedTo({ code: CODE, next })).toBe(next);
  });
  it('a non-Latin query value comes back percent-encoded (the same URL), never raw', async () => {
    expect(await redirectedTo({ code: CODE, next: '/customers?q=وردة' })).toBe(
      '/customers?q=%D9%88%D8%B1%D8%AF%D8%A9',
    );
  });
});

describe('stepUpAction: no redirect without a successful step-up', () => {
  it('a code that is not 6 digits is refused before the API is called', async () => {
    await expect(
      stepUpAction(undefined, form({ code: '12', next: '/\t/evil.example' })),
    ).resolves.toBe('Enter the 6-digit code from your authenticator app.');
    expect(h.stepUp).not.toHaveBeenCalled();
  });
  it('a wrong code returns the message and does not redirect', async () => {
    h.stepUp.mockRejectedValue(new ApiError(401, 'MFA_FAILED', 'invalid verification code'));
    await expect(stepUpAction(undefined, form({ code: CODE, next: '/stock' }))).resolves.toBe(
      'That code is not valid. Try the next code.',
    );
  });
  it('an expired session still goes to sign-in (unchanged)', async () => {
    h.stepUp.mockRejectedValue(new ApiError(401, 'UNAUTHENTICATED', 'expired'));
    expect(await redirectedTo({ code: CODE, next: '/stock' })).toBe('/login');
  });
});

describe('stepUpAction uses the shared helper', () => {
  it('imports safeInternalPath and keeps no local copy of the old check', () => {
    const src = readFileSync(new URL('./actions.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/import\s*\{\s*safeInternalPath\s*\}\s*from\s*'@\/lib\/safe-redirect'/);
    expect(src).toMatch(/safeInternalPath\(\s*formData\.get\(\s*'next'\s*\)\s*\)/);
    expect(src).not.toMatch(/function safeNext|startsWith\('\/\/'\)/);
  });
});
