import type { NextRequest } from 'next/server';

/**
 * 307 rotate-before-render (follow-up to C-2). When a PAGE NAVIGATION needs a refresh, the proxy rotates the session and answers `307` to the
 * same path and query with the new cookies, instead of rendering in place. The query is the one Next hands the proxy, which Next has already
 * re-serialised while stripping `_rsc` (`%20` → `+`, a bare `flag` → `flag=`, `~` → `%7E`): the same parameters and values, but not always
 * the same bytes the browser sent. The browser stores the cookies when it reads the redirect — before any page HTML, RSC payload or data
 * request exists — so nothing that page does can still carry the spent refresh token. (Rendering in place sends Set-Cookie only with the
 * page's first body chunk, which Next flushes after the whole shell has rendered.)
 *
 * Only a top-level document navigation qualifies. Everything else keeps the in-place refresh it had before this change: server actions
 * (POST, and their own 401 → /login), RSC / router requests and prefetches (Next's client router handles redirects of those itself, so they
 * are left alone), fetch() calls, frames, HEAD, and clients that send no Fetch Metadata.
 *
 * What actually excludes RSC and router requests in production is the Fetch Metadata check: the browser sets `Sec-Fetch-Mode` /
 * `Sec-Fetch-Dest` itself (a page script cannot), and a `fetch()` is never `navigate` / `document`. Next 16 deletes the `rsc`,
 * `next-router-*` and `next-hmr-refresh` headers and the `_rsc` parameter before the proxy runs (next/dist/server/web/adapter.js), so the
 * ROUTER_HEADERS and `_rsc` checks below only ever see `next-action`; the rest stay as a backstop in case that stripping changes (it is
 * skipped, for one, when `__NEXT_NO_MIDDLEWARE_URL_NORMALIZE` is set).
 */

/** headers Next's client router sets on RSC, prefetch and server-action requests (next/dist/client/components/app-router-headers) */
const ROUTER_HEADERS = [
  'rsc',
  'next-action',
  'next-router-prefetch',
  'next-router-segment-prefetch',
  'next-router-state-tree',
  'next-hmr-refresh',
] as const;
/** a Location longer than this is not worth the risk of a proxy or browser truncating it: refresh in place instead */
export const MAX_REDIRECT_TARGET_LENGTH = 2048;

/** true only for a browser's top-level page load (typed URL, link, reload, back/forward) */
export function isDocumentNavigation(request: NextRequest): boolean {
  if (request.method !== 'GET') return false;
  const h = request.headers;
  if (h.get('sec-fetch-mode') !== 'navigate' || h.get('sec-fetch-dest') !== 'document')
    return false;
  if (ROUTER_HEADERS.some((name) => h.has(name))) return false;
  if (request.nextUrl.searchParams.has('_rsc')) return false;
  // speculative loads (link prefetch / prerender) are not the owner opening the page
  const purpose = `${h.get('sec-purpose') ?? ''} ${h.get('purpose') ?? ''}`.toLowerCase();
  if (purpose.includes('prefetch') || purpose.includes('prerender')) return false;
  return true;
}

/**
 * The request's own path and query as an absolute URL on the request's own origin, or `null` unless that is provably safe. Nothing outside
 * the request URL is used (no Host-derived rebuild, no `x-forwarded-*`, no parameter), and Next turns a same-host Location into a path-only one
 * before it leaves the server. Refused (the caller then refreshes in place, as before):
 * - a path that is not absolute, or starts with `//` (protocol-relative — `\` is already `/` after URL parsing);
 * - any backslash or control character left in the path or query;
 * - an ENCODED slash, backslash or control character in the path (`%2F`, `%5C`, `%00`–`%1F`, `%7F`), which some intermediaries decode;
 * - a target over `MAX_REDIRECT_TARGET_LENGTH`;
 * - anything that does not resolve back to exactly the same origin, path and query.
 */
export function sameOriginTarget(url: {
  origin: string;
  pathname: string;
  search: string;
}): URL | null {
  const { origin, pathname, search } = url;
  const target = `${pathname}${search}`;
  if (target.length > MAX_REDIRECT_TARGET_LENGTH) return null;
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return null;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what this refuses
  if (/[\\\u0000-\u001f\u007f]/.test(target)) return null;
  if (/%(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(pathname)) return null;
  let out: URL;
  try {
    out = new URL(target, origin);
  } catch {
    return null;
  }
  if (out.origin !== origin || out.pathname !== pathname || out.search !== search) return null;
  return out;
}
