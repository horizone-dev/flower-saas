import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import {
  isDocumentNavigation,
  MAX_REDIRECT_TARGET_LENGTH,
  sameOriginTarget,
} from './refresh-redirect';

/**
 * The 307 rotate-before-render helpers on their own. `sameOriginTarget` is also fed RAW parts (not produced by URL parsing): the proxy only
 * ever hands it `request.nextUrl`, but the checks must not depend on that. The checks overlap on purpose, and not every one can fail alone:
 * the final round-trip comparison also rejects a `//` path (it resolves to another origin) and every control character tested here (URL
 * parsing strips tab / CR / LF and percent-encodes the rest). So removing the `//` check, or only the control-character class of the
 * character check, is not caught by itself; removing either together with the round-trip check is. The backslash part of the character check
 * (a raw `\` in the query survives URL parsing), the encoded-character check and the length cap are each caught on their own.
 */
const ORIGIN = 'http://owner.test';
const parts = (pathname: string, search = '') => ({ origin: ORIGIN, pathname, search });

describe('sameOriginTarget', () => {
  it('returns the same origin, path and query for a safe target', () => {
    const t = sameOriginTarget(parts('/products/abc', '?q=rose&page=2'))!;
    expect(t.origin).toBe(ORIGIN);
    expect(t.pathname + t.search).toBe('/products/abc?q=rose&page=2');
  });

  it('refuses a protocol-relative path even before it is resolved', () => {
    expect(sameOriginTarget(parts('//evil.example/x'))).toBeNull();
    expect(sameOriginTarget(parts('///evil.example'))).toBeNull();
  });

  it('refuses a relative or empty path', () => {
    expect(sameOriginTarget(parts('products'))).toBeNull();
    expect(sameOriginTarget(parts(''))).toBeNull();
    expect(sameOriginTarget(parts('evil.example/x'))).toBeNull();
  });

  it('refuses a raw backslash or control character anywhere (path or query)', () => {
    for (const [p, q] of [
      ['/\\evil.example', ''],
      ['/a\\b', ''],
      ['/a\tb', ''],
      ['/a\nb', ''],
      ['/a\rb', ''],
      ['/a\u0000b', ''],
      ['/a\u007fb', ''],
      ['/products', '?q=a\r\nSet-Cookie:x=1'],
      ['/products', '?q=a\\b'],
    ] as const) {
      expect(sameOriginTarget(parts(p, q)), JSON.stringify([p, q])).toBeNull();
    }
  });

  it('refuses an ENCODED slash, backslash or control character in the path (any case)', () => {
    for (const p of [
      '/%2F%2Fevil.example',
      '/%2fx',
      '/%5Cx',
      '/%5cx',
      '/a%00b',
      '/a%0Db',
      '/a%1fb',
      '/a%7Fb',
    ]) {
      expect(sameOriginTarget(parts(p)), p).toBeNull();
    }
  });

  it('allows encoded characters in the QUERY (they cannot move the origin)', () => {
    const t = sameOriginTarget(parts('/security', '?next=%2F%2Fevil.example&x=%0A'))!;
    expect(t.origin).toBe(ORIGIN);
    expect(t.search).toBe('?next=%2F%2Fevil.example&x=%0A');
  });

  it(`refuses a target longer than ${MAX_REDIRECT_TARGET_LENGTH} characters, accepts one at the limit`, () => {
    const path = `/${'a'.repeat(MAX_REDIRECT_TARGET_LENGTH - 1)}`;
    expect(sameOriginTarget(parts(path))).not.toBeNull();
    expect(sameOriginTarget(parts(`${path}a`))).toBeNull();
  });

  it('refuses parts that do not round-trip to exactly themselves (dot segments, a stray fragment, a malformed origin)', () => {
    expect(sameOriginTarget(parts('/a/../b'))).toBeNull();
    expect(sameOriginTarget(parts('/a/./b'))).toBeNull();
    expect(sameOriginTarget(parts('/products', '?q=1#frag'))).toBeNull();
    expect(sameOriginTarget({ origin: 'not a url', pathname: '/x', search: '' })).toBeNull();
  });
});

describe('isDocumentNavigation', () => {
  const NAV = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  const r = (headers: Record<string, string>, path = '/products', method = 'GET') =>
    new NextRequest(`${ORIGIN}${path}`, { method, headers });

  it('a top-level page load is one', () => {
    expect(isDocumentNavigation(r(NAV))).toBe(true);
  });

  it('nothing else is', () => {
    expect(isDocumentNavigation(r(NAV, '/products', 'POST'))).toBe(false);
    expect(isDocumentNavigation(r(NAV, '/products', 'HEAD'))).toBe(false);
    expect(isDocumentNavigation(r({}))).toBe(false);
    expect(isDocumentNavigation(r({ ...NAV, 'sec-fetch-mode': 'no-cors' }))).toBe(false);
    expect(isDocumentNavigation(r({ ...NAV, 'sec-fetch-dest': 'empty' }))).toBe(false);
    for (const h of [
      'rsc',
      'next-action',
      'next-router-prefetch',
      'next-router-segment-prefetch',
      'next-router-state-tree',
      'next-hmr-refresh',
    ])
      expect(isDocumentNavigation(r({ ...NAV, [h]: '1' })), h).toBe(false);
    expect(isDocumentNavigation(r(NAV, '/products?_rsc=x'))).toBe(false);
    expect(isDocumentNavigation(r({ ...NAV, 'sec-purpose': 'prefetch;prerender' }))).toBe(false);
    expect(isDocumentNavigation(r({ ...NAV, 'sec-purpose': 'Prerender' }))).toBe(false);
    expect(isDocumentNavigation(r({ ...NAV, purpose: 'prefetch' }))).toBe(false);
  });
});
