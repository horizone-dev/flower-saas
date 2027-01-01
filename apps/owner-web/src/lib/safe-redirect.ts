/**
 * Where a "come back here afterwards" value (`next`) may send the owner. Server-side only: the server action is the boundary, because a form
 * posted without JavaScript is redirected by the server's own `303 Location` and no client check runs.
 *
 * A string-prefix check on the RAW value is not enough. Browsers, the Next.js client router and Node all resolve the target with the WHATWG URL
 * parser, which first DELETES every TAB, LF and CR: `"/<TAB>/evil.example"` passes a `startsWith('/') && !startsWith('//')` test but resolves to
 * `https://evil.example/`. So this helper rejects the dangerous raw characters, then parses the value exactly as a browser would and returns the
 * parser's own serialisation (pathname + search + hash). That output is printable ASCII only, so it is always a valid HTTP header value: a
 * non-Latin character is percent-encoded instead of making Node throw `ERR_INVALID_CHAR` (an HTTP 500).
 */
export const SAFE_REDIRECT_FALLBACK = '/products';
/** the longest `next` accepted, before AND after serialisation; every target Owner Web builds itself is far shorter */
export const SAFE_REDIRECT_MAX_LENGTH = 2048;

/** never contacted: only used to resolve the value and compare origins (`.invalid` is reserved and cannot resolve, RFC 2606) */
const BASE = 'https://owner-web.invalid';
/**
 * Any control, format or separator character — ASCII or not: C0 and C1 controls incl. TAB/LF/CR/NUL/VT/DEL (`Cc`), invisible format characters
 * such as bidi overrides, zero-width characters and the BOM (`Cf`), and every space / line / paragraph separator incl. the ASCII space
 * (`Z`). None appears in a target Owner Web builds itself.
 */
const CONTROL_FORMAT_OR_SPACE = /[\p{Cc}\p{Cf}\p{Z}]/u;
/** a `%` that does not start a two-digit hex escape (malformed percent-encoding) */
const MALFORMED_PERCENT = /%(?![0-9A-Fa-f]{2})/;
/** an unpaired UTF-16 surrogate: not a real character, so the value is malformed */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** what may leave this module: printable ASCII only (`!` … `~`), so it is always a valid `Location` / `x-action-redirect` header value */
const HEADER_SAFE = /^[!-~]+$/;

/**
 * The internal path `raw` stands for, or `null` when it is rejected. A legitimate path, query, fragment and trailing slash comes back unchanged,
 * or re-serialised to the equivalent URL a browser would request (non-ASCII and a few ASCII characters such as `'` in a query percent-encoded;
 * harmless dot segments resolved).
 *
 * The origin check and the final HEADER_SAFE check cannot fail for a value that passed the earlier checks (a single-slash path free of
 * controls and backslashes always resolves to the base origin, and the WHATWG serialiser emits printable ASCII only). They are kept on
 * purpose as defence in depth, so a future change to an earlier check cannot silently open a redirect.
 */
export function parseInternalPath(raw: unknown): string | null {
  // 1. a non-empty string within the length limit
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > SAFE_REDIRECT_MAX_LENGTH)
    return null;
  // 2. no control, format or space character, no backslash, no malformed percent-encoding, no unpaired surrogate
  if (
    CONTROL_FORMAT_OR_SPACE.test(raw) ||
    raw.includes('\\') ||
    MALFORMED_PERCENT.test(raw) ||
    LONE_SURROGATE.test(raw)
  )
    return null;
  // 3. exactly one leading slash (a path on this site, not a protocol-relative or absolute URL)
  if (raw[0] !== '/' || raw[1] === '/') return null;
  // 4. parse it the way the browser will, against a fixed base, and require the same origin
  let url: URL;
  try {
    url = new URL(raw, BASE);
  } catch {
    return null;
  }
  if (url.origin !== BASE) return null;
  // 5. the parser's serialisation, re-checked: resolving dot segments (also `%2e%2e`) can turn `/a/..//x` into `//x`,
  //    and percent-encoding can make it longer than the input
  const out = `${url.pathname}${url.search}${url.hash}`;
  if (
    out.length > SAFE_REDIRECT_MAX_LENGTH ||
    !HEADER_SAFE.test(out) ||
    out[0] !== '/' ||
    out[1] === '/' ||
    out.includes('\\') ||
    MALFORMED_PERCENT.test(out)
  )
    return null;
  return out;
}

/** A path inside Owner Web (`/…`, never `//…`, printable ASCII, header-safe) for `raw`, or `/products` when `raw` is rejected. */
export function safeInternalPath(raw: unknown): string {
  return parseInternalPath(raw) ?? SAFE_REDIRECT_FALLBACK;
}
