import { readFileSync } from 'node:fs';
import { validateHeaderValue } from 'node:http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The company picker's server action stores the choice, then returns the owner to `next` only through the shared `safeInternalPath` helper.
 * `redirect()` is replaced by a stub that throws like Next's own, so the test sees the exact target the server would send. Only the cookie write
 * is stubbed; the helper is real.
 */
const h = vi.hoisted(() => ({ setSelectedCompany: vi.fn<(id: string) => Promise<void>>() }));
vi.mock('next/navigation', () => ({
  redirect: (url: string): never => {
    throw Object.assign(new Error('NEXT_REDIRECT'), {
      digest: `NEXT_REDIRECT;push;${url};307;`,
      url,
    });
  },
}));
vi.mock('@/lib/org', () => ({ setSelectedCompany: h.setSelectedCompany }));

import { selectCompanyAction } from './actions';

const COMPANY = '0b6e6951-4311-4f73-a423-649861733671';
const UUID = '3731e888-d4dd-4d5f-99fd-f88d08e28ed7';

async function redirectedTo(fields: Record<string, string>): Promise<string> {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  try {
    await selectCompanyAction(f);
    throw new Error('expected a redirect, the action returned');
  } catch (err) {
    const url = (err as { url?: unknown }).url;
    if (typeof url !== 'string') throw err;
    return url;
  }
}

beforeEach(() => {
  h.setSelectedCompany.mockReset();
  h.setSelectedCompany.mockResolvedValue(undefined);
});

describe('selectCompanyAction: a hostile next never leaves Owner Web', () => {
  const hostile: [string, string, string][] = [
    ['TAB (the reported bypass)', '/\t/evil.example', '/products'],
    ['two TABs', '/\t\t/evil.example', '/products'],
    ['protocol-relative', '//evil.example', '/products'],
    ['LF', '/\n/evil.example', '/products'],
    ['CR', '/\r/evil.example', '/products'],
    ['CRLF', '/\r\n/evil.example', '/products'],
    ['NUL', '/\u0000/evil.example', '/products'],
    ['VT', '/\u000b/evil.example', '/products'],
    ['DEL', '/\u007f/evil.example', '/products'],
    ['backslash', '/\\evil.example', '/products'],
    ['absolute URL', 'http://evil.example/products', '/products'],
    ['javascript:', 'javascript:alert(1)', '/products'],
    ['data:', 'data:text/html,x', '/products'],
    ['dot-segment traversal', '/a/..//evil.example', '/products'],
    ['encoded dot-segment traversal', '/products/%2e%2e//evil.example', '/products'],
    ['malformed percent', '/%', '/products'],
    // FormData stores USVStrings: an unpaired surrogate is already U+FFFD when the action reads it (the helper itself rejects a raw one)
    ['lone surrogate (FormData turns it into U+FFFD)', '/\udc00', '/%EF%BF%BD'],
    ['empty', '', '/products'],
    [
      'fullwidth solidus (percent-encoded, stays internal)',
      '/／/evil.example',
      '/%EF%BC%8F/evil.example',
    ],
    ['non-Latin path (percent-encoded, stays internal)', '/محل', '/%D9%85%D8%AD%D9%84'],
  ];
  it.each(hostile)('%s', async (_label, next, expected) => {
    const to = await redirectedTo({ companyId: COMPANY, next });
    expect(to).toBe(expected);
    expect(() => validateHeaderValue('Location', to)).not.toThrow();
    expect(() => validateHeaderValue('x-action-redirect', `${to};push`)).not.toThrow();
    expect(h.setSelectedCompany).toHaveBeenCalledWith(COMPANY);
  });
  it('a missing next falls back to /products', async () => {
    expect(await redirectedTo({ companyId: COMPANY })).toBe('/products');
  });
});

describe('selectCompanyAction: legitimate targets are kept exactly', () => {
  const legitimate = [
    '/products',
    `/products/${UUID}`,
    '/customers',
    `/customers/${UUID}`,
    '/stock',
    `/stock?branch=${UUID}`,
    '/receivables',
    '/reports',
    '/setup?step=1',
    '/setup?step=3&error=Choose%20the%20accounting%20timezone.',
    '/stock/?branch=x',
    '/products#top',
  ];
  it.each(legitimate)('%s', async (next) => {
    expect(await redirectedTo({ companyId: COMPANY, next })).toBe(next);
  });
});

describe('selectCompanyAction: the company id check is unchanged', () => {
  it('a malformed company id goes back to the picker and stores nothing', async () => {
    expect(await redirectedTo({ companyId: 'not-a-uuid', next: '/stock' })).toBe('/company');
    expect(h.setSelectedCompany).not.toHaveBeenCalled();
  });
});

describe('selectCompanyAction uses the shared helper', () => {
  it('imports safeInternalPath and keeps no local copy of the old check', () => {
    const src = readFileSync(new URL('./actions.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/import\s*\{\s*safeInternalPath\s*\}\s*from\s*'@\/lib\/safe-redirect'/);
    expect(src).toMatch(/safeInternalPath\(\s*form\.get\(\s*'next'\s*\)\s*\)/);
    expect(src).not.toMatch(/function safeNext|startsWith\('\/\/'\)/);
  });
});
