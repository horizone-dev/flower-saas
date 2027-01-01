import { validateHeaderValue } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  SAFE_REDIRECT_FALLBACK,
  SAFE_REDIRECT_MAX_LENGTH,
  parseInternalPath,
  safeInternalPath,
} from './safe-redirect';

/** the Owner Web origin as a browser would see it; every redirect target is resolved against a page on it */
const ORIGIN = 'https://owner.example';
const PAGE = `${ORIGIN}/step-up?next=x`;
const UUID = '0b6e6951-4311-4f73-a423-649861733671';

/**
 * The properties every value returned by `safeInternalPath` must have, whatever the input:
 *  - Node accepts it as a `Location` and as an `x-action-redirect` header value (no `ERR_INVALID_CHAR`, so no HTTP 500);
 *  - it is printable ASCII only;
 *  - resolved by the WHATWG URL parser (the browser, the Next client) against an Owner Web page it stays on Owner Web;
 *  - it is a path (`/…`), never protocol-relative (`//…`), and contains no backslash.
 */
function expectSafeTarget(out: string): void {
  expect(() => validateHeaderValue('Location', out)).not.toThrow();
  expect(() => validateHeaderValue('x-action-redirect', `${out};push`)).not.toThrow();
  expect(out).toMatch(/^[!-~]+$/);
  expect(new URL(out, PAGE).origin).toBe(ORIGIN);
  expect(out.startsWith('/')).toBe(true);
  expect(out.startsWith('//')).toBe(false);
  expect(out.includes('\\')).toBe(false);
}

describe('why a raw prefix check is not enough', () => {
  it('the URL parser deletes TAB, LF and CR before parsing, so "/<TAB>/host" resolves to an external origin', () => {
    // this is what the old `startsWith('/') && !startsWith('//')` check let through
    for (const c of ['\t', '\n', '\r']) {
      expect(new URL(`/${c}/evil.example`, PAGE).origin).toBe('https://evil.example');
    }
  });
});

describe('safeInternalPath: hostile input is REJECTED (not merely normalised) and falls back to /products', () => {
  const hostile: [string, unknown][] = [
    ['protocol-relative', '//evil.example'],
    ['protocol-relative with path', '//evil.example/products'],
    ['TAB', '/\t/evil.example'],
    ['two TABs', '/\t\t/evil.example'],
    ['leading TAB', '\t//evil.example'],
    ['trailing TAB', '/products\t'],
    ['LF', '/\n/evil.example'],
    ['CR', '/\r/evil.example'],
    ['CRLF', '/\r\n/evil.example'],
    ['CRLF header injection', '/products\r\nSet-Cookie: x=1'],
    ['NUL', '/\u0000/evil.example'],
    ['VT', '/\u000b/evil.example'],
    ['form feed', '/\u000c/evil.example'],
    ['DEL', '/\u007f/evil.example'],
    ['space', '/ /evil.example'],
    ['leading space', ' /products'],
    ['trailing space', '/products '],
    ['backslash after slash', '/\\evil.example'],
    ['backslash first', '\\/evil.example'],
    ['double backslash', '\\\\evil.example'],
    ['TAB then backslash', '/\t\\evil.example'],
    ['backslash in query', '/products?x=\\'],
    ['absolute https URL', 'https://evil.example'],
    ['absolute http URL with path', 'http://evil.example/products'],
    ['scheme without slashes', 'https:evil.example'],
    ['upper-case scheme', 'HTTPS://evil.example'],
    ['javascript:', 'javascript:alert(1)'],
    ['javascript: after slash-less prefix', 'javascript://%0aalert(1)'],
    ['data:', 'data:text/html,<script>alert(1)</script>'],
    ['relative path without slash', 'products'],
    ['dot-relative path', './products'],
    ['query only', '?next=//evil.example'],
    ['fragment only', '#top'],
    ['dot-segment traversal to //', '/a/..//evil.example'],
    ['dot-segment traversal from a real route', '/products/..//evil.example'],
    ['encoded dot-segment traversal', '/products/%2e%2e//evil.example'],
    ['upper-case encoded dot-segment traversal', '/products/%2E%2E//evil.example'],
    ['mixed encoded dot-segment traversal', '/products/.%2e//evil.example'],
    ['single-dot segment to //', '/.//evil.example'],
    ['double-dot segment from the root to //', '/..//evil.example'],
    ['encoded dot segments in sequence to //', '/%2e/%2e%2e//evil.example'],
    // non-ASCII control, format and space characters are rejected too (never silently encoded)
    ['C1 control NEL U+0085', '/a\u0085b'],
    ['no-break space U+00A0', '/a\u00a0b'],
    ['soft hyphen U+00AD (format)', '/a\u00adb'],
    ['zero-width space U+200B', '/a\u200bb'],
    ['right-to-left override U+202E', '/a\u202eb'],
    ['line separator U+2028', '/a\u2028b'],
    ['paragraph separator U+2029', '/a\u2029b'],
    ['ideographic space U+3000', '/a\u3000b'],
    ['byte-order mark U+FEFF', '/\ufeffproducts'],
    ['malformed percent (bare %)', '/%'],
    ['malformed percent (one hex digit)', '/%2'],
    ['malformed percent (not hex)', '/%zz'],
    ['malformed percent in query', '/products?q=100%'],
    ['lone high surrogate', '/\ud800'],
    ['lone low surrogate', '/\udc00'],
    ['reversed surrogate pair', '/\udc00\ud800'],
    ['lone surrogate in query', '/products?q=\ud83d'],
    ['empty string', ''],
    ['undefined (field missing)', undefined],
    ['null (form.get of a missing field)', null],
    ['number', 42],
    ['object', { toString: () => '/products' }],
    ['array', ['/products']],
    ['over the length limit', `/${'a'.repeat(SAFE_REDIRECT_MAX_LENGTH)}`],
  ];
  it.each(hostile)('%s', (_label, input) => {
    // rejected outright: a value that only normalised to "/products" would not return null here
    expect(parseInternalPath(input)).toBeNull();
    const out = safeInternalPath(input);
    expect(out).toBe(SAFE_REDIRECT_FALLBACK);
    expectSafeTarget(out);
  });

  it('a File value (FormData can hold one) falls back', () => {
    expect(safeInternalPath(new File(['x'], '/products'))).toBe(SAFE_REDIRECT_FALLBACK);
  });

  it('exactly at the length limit is accepted, one character more is not', () => {
    const atLimit = `/${'a'.repeat(SAFE_REDIRECT_MAX_LENGTH - 1)}`;
    expect(atLimit).toHaveLength(SAFE_REDIRECT_MAX_LENGTH);
    expect(safeInternalPath(atLimit)).toBe(atLimit);
    expect(safeInternalPath(`${atLimit}a`)).toBe(SAFE_REDIRECT_FALLBACK);
  });

  it('the length limit also applies AFTER percent-encoding (a short non-Latin input can serialise to a huge header)', () => {
    const fits = `/${'中'.repeat(200)}`; // 201 characters in, 1,801 out
    expect(safeInternalPath(fits)).toHaveLength(1 + 200 * 9);
    expectSafeTarget(safeInternalPath(fits));
    const tooLong = `/${'中'.repeat(228)}`; // 229 characters in, 2,053 out
    expect(tooLong.length).toBeLessThan(SAFE_REDIRECT_MAX_LENGTH);
    expect(parseInternalPath(tooLong)).toBeNull();
    expect(safeInternalPath(tooLong)).toBe(SAFE_REDIRECT_FALLBACK);
  });
});

describe('safeInternalPath: encoded control characters stay inert (never decoded) and stay on Owner Web', () => {
  const inert = [
    '/%09/evil.example', // encoded TAB
    '/%0a/evil.example', // encoded LF
    '/%0d%0a/evil.example', // encoded CRLF
    '/%00/evil.example', // encoded NUL
    '/%7f/evil.example', // encoded DEL
    '/%2509/evil.example', // double-encoded TAB
    '/%2F/evil.example', // encoded slash
    '/%2f%2fevil.example', // encoded double slash
    '/%5C/evil.example', // encoded backslash
    '/products?next=%2F%09%2Fevil.example', // a hostile value inside a query parameter
  ];
  it.each(inert)('%s', (input) => {
    const out = safeInternalPath(input);
    expect(out).toBe(input);
    expectSafeTarget(out);
  });
});

describe('safeInternalPath: non-Latin input is returned percent-encoded (header-safe), never raw', () => {
  const unicode: [string, string, string][] = [
    ['Arabic path', '/محل', '/%D9%85%D8%AD%D9%84'],
    ['Arabic query value', '/customers?q=وردة', '/customers?q=%D9%88%D8%B1%D8%AF%D8%A9'],
    ['accented Latin', '/café', '/caf%C3%A9'],
    ['emoji (a valid surrogate pair)', '/products?q=🌹', '/products?q=%F0%9F%8C%B9'],
    ['fullwidth solidus', '/／/evil.example', '/%EF%BC%8F/evil.example'],
    ['fullwidth solidus pair', '/／／evil.example', '/%EF%BC%8F%EF%BC%8Fevil.example'],
    ['fullwidth reverse solidus', '/＼evil.example', '/%EF%BC%BCevil.example'],
    ['non-Latin in fragment', '/reports#ملخص', '/reports#%D9%85%D9%84%D8%AE%D8%B5'],
    ['division slash look-alike U+2215', '/\u2215/evil.example', '/%E2%88%95/evil.example'],
    [
      'fraction slash look-alike U+2044',
      '/\u2044\u2044evil.example',
      '/%E2%81%84%E2%81%84evil.example',
    ],
  ];
  it.each(unicode)('%s', (_label, input, expected) => {
    const out = safeInternalPath(input);
    expect(out).toBe(expected);
    expectSafeTarget(out);
  });
  it('the raw non-Latin value itself would make Node throw as a header (the HTTP 500 this prevents)', () => {
    expect(() => validateHeaderValue('Location', '/／/evil.example')).toThrow();
    expect(() => validateHeaderValue('Location', '/محل')).toThrow();
  });
});

describe('safeInternalPath: legitimate Owner Web targets come back unchanged', () => {
  const legitimate = [
    // every `next` PR #44 builds (lib/org.ts guarded/ownerOrg callers, customers/actions.ts, catalog-actions.ts run(back))
    '/products',
    `/products/${UUID}`,
    '/company',
    '/customers',
    `/customers/${UUID}`,
    '/stock',
    `/stock?branch=${UUID}`,
    '/receivables',
    '/reports',
    // the Company Setup Wizard's stepHref outputs
    '/setup?step=1',
    '/setup?step=2',
    '/setup?step=6',
    '/setup?step=6&ok=Till%20POS-02%20added.',
    '/setup?step=6&error=y%26z',
    '/setup?step=3&error=Choose%20the%20accounting%20timezone.',
    // queries, fragments, trailing slashes
    '/',
    '/products/',
    `/products/${UUID}/`,
    '/stock/?branch=x',
    '/customers?cursor=abc&branch=def',
    '/products#top',
    '/reports?from=2026-12-01&to=2026-12-12#summary',
    '/products?ok=Saved',
    '/products?q=a+b',
    '/products/a.b',
    '/products/..', // dot segments that stay on a single-slash path are fine (resolves to "/")
  ];
  it.each(legitimate.filter((p) => !p.endsWith('/..')))('%s', (input) => {
    const out = safeInternalPath(input);
    expect(out).toBe(input);
    expectSafeTarget(out);
  });
  it('an apostrophe in a query is re-serialised to the equivalent %27 (the same URL a browser requests)', () => {
    expect(safeInternalPath("/setup?step=3&error=Can't%20save")).toBe(
      '/setup?step=3&error=Can%27t%20save',
    );
  });
  it('a harmless dot segment is resolved, not rejected', () => {
    expect(safeInternalPath('/products/..')).toBe('/');
    expect(safeInternalPath('/products/./a')).toBe('/products/a');
    expect(safeInternalPath('/products/%2e%2e/customers')).toBe('/customers');
  });
});

describe('safeInternalPath: every output is a safe Location header (seeded fuzz)', () => {
  it('200,000 random values from a hostile alphabet never produce an unsafe or external target', () => {
    const alphabet = [
      '/',
      '/',
      '\\',
      '\t',
      '\n',
      '\r',
      '.',
      '%',
      '2',
      'e',
      'E',
      'f',
      'F',
      '0',
      '9',
      'c',
      'C',
      ':',
      '?',
      '#',
      '@',
      'evil.example',
      ' ',
      '\u0000',
      '\u007f',
      '／',
      '\ud800',
      '\udc00',
      'م',
      'a',
      'https:',
      'javascript:',
      '\u00a0',
      '\u0085',
      '\u202e',
      '\u2215',
      '中',
    ];
    // xorshift32, seeded (deterministic run to run); an LCG's low bits cycle too fast for `% 32`
    let seed = 20261212;
    const next = (n: number): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % n;
    };
    let accepted = 0;
    for (let i = 0; i < 200_000; i++) {
      let s = '';
      const len = 1 + next(12);
      for (let j = 0; j < len; j++) s += alphabet[next(alphabet.length)];
      const out = safeInternalPath(s);
      if (out !== SAFE_REDIRECT_FALLBACK) accepted++;
      // cheap checks on every value; the full assertion set on a sample (it is the same property)
      if (!/^[!-~]+$/.test(out) || out.startsWith('//') || new URL(out, PAGE).origin !== ORIGIN)
        expect.fail(`unsafe output ${JSON.stringify(out)} for input ${JSON.stringify(s)}`);
      if (i % 1000 === 0) expectSafeTarget(out);
    }
    // the fuzz must exercise the accepting path too, not only the fallback
    expect(accepted).toBeGreaterThan(1000);
  });
});
