import { NextResponse, type NextRequest } from 'next/server';
import { createApiClient } from '@flower/api-client';
import {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  REFRESH_HOP_COOKIE,
  accessCookieOptions,
  refreshCookieOptions,
  refreshHopCookieOptions,
} from '@/lib/session-cookies';
import {
  accessTokenNeedsRefresh,
  createSessionRefresher,
  type RefreshSource,
} from '@/lib/session-refresh';
import { isDocumentNavigation, sameOriginTarget } from '@/lib/refresh-redirect';

/**
 * Keep the owner signed in past the API's 10-minute access-token lifetime (C-2). Before a page render or server action, if the access token is
 * missing or about to expire and a refresh cookie exists, rotate it with the API's existing `POST /v1/auth/refresh` (body transport, the same
 * one sign-in uses) and hand the new cookies both to this request's render and to the browser.
 *
 * - The API stays the authority: it verifies every token and applies every expiry, revocation and reuse rule. Nothing here extends a session.
 * - A refused refresh (session expired, signed out elsewhere, revoked, reused) clears both cookies; the (app) layout then sends the owner to
 *   /login. An unreachable API changes nothing, so an outage does not sign anyone out.
 * - Every server action still checks its own API answer (401 → /login), per Next's guidance not to rely on the proxy for authorization.
 * - `/login` is skipped: it is a statically prerendered page that Next marks publicly cacheable, and the sign-in action sets its own cookies.
 *   Every response on which this proxy sets or clears a session cookie is marked `private, no-store`, so no shared cache can keep it.
 *
 * Rotate before render (`lib/refresh-redirect.ts`): for a top-level PAGE NAVIGATION the rotated cookies are delivered on a `307` to the same
 * path and query (the query as Next hands it to the proxy: re-serialised, e.g. `%20` → `+`) instead of on the rendered page, so the browser
 * holds them before the page or any of its requests exist. The redirect is skipped — and the refresh happens in place, as for every other
 * request — when any loop guard trips:
 *   1. the request already carries the hop marker (it IS the follow-up of a redirect);
 *   2. the result came from the grace window (this browser sent the old cookies after the rotation: it did not store the last ones);
 *   3. the new access token already counts as expiring on this host's clock (the follow-up would refresh again);
 *   4. the request's own path and query are not a provably safe same-origin target.
 * A browser that keeps the redirect's cookies comes back with a fresh access token, which guard 3 guarantees, so its follow-up is not
 * refreshed at all. Guard 1 matters when a refresh is needed again while the marker is alive: the browser kept the new refresh cookie but
 * dropped the access cookie, or another navigation needs a refresh within the marker's 20 seconds. A browser that keeps none of the
 * redirect's cookies but sent an access cookie comes back with the old pair and is stopped by guard 2, so it still gets its page. One that
 * sent NO access cookie (a returning owner whose 12-hour access cookie has gone) is not shared through the grace window: if it keeps nothing
 * from the redirect, its follow-up replays the spent refresh token, which the API treats as reuse — the session ends and the owner is sent
 * to sign in, never looped (before this change the same browser was ended on its next request instead).
 */

function baseUrl(): string {
  return (
    process.env['API_BASE_URL'] ??
    process.env['NEXT_PUBLIC_API_BASE_URL'] ??
    'http://localhost:3001'
  );
}

/** the API call (exported for the tests' control case) */
export const refreshWithApi = (refreshToken: string) =>
  createApiClient({ baseUrl: baseUrl(), getAccessToken: () => null }).refresh(refreshToken);

const refreshSession = createSessionRefresher({ refresh: refreshWithApi });

/** never store a response that carries session cookies (browser, CDN or any proxy in between) */
function noStore(res: NextResponse): NextResponse {
  res.headers.set('Cache-Control', 'private, no-store, max-age=0');
  return res;
}

export async function proxy(request: NextRequest): Promise<NextResponse> {
  if (request.nextUrl.pathname === '/login') return NextResponse.next();
  const refreshToken = request.cookies.get(REFRESH_COOKIE)?.value;
  if (!refreshToken) return NextResponse.next();
  const access = request.cookies.get(ACCESS_COOKIE)?.value;
  if (!accessTokenNeedsRefresh(access, Math.floor(Date.now() / 1000))) return NextResponse.next();

  // bound to the access cookie sent alongside: only the same browser's requests share a rotation (see session-refresh.ts)
  const { result, source } = await refreshSession.withSource(refreshToken, access ?? '');
  if (result.kind === 'unavailable') return NextResponse.next();
  const hopped = request.cookies.has(REFRESH_HOP_COOKIE);

  if (result.kind === 'ended') {
    request.cookies.delete(ACCESS_COOKIE);
    request.cookies.delete(REFRESH_COOKIE);
    const res = NextResponse.next({ request: { headers: request.headers } });
    // an Expires date as well as Max-Age=0: Next re-reads the proxy's cookies into the render (and back out on a redirect) and drops a falsy
    // `maxAge: 0` on the way, which would leave an empty session cookie behind; the date survives that copy
    res.cookies.set(ACCESS_COOKIE, '', {
      ...accessCookieOptions(),
      maxAge: 0,
      expires: new Date(0),
    });
    res.cookies.set(REFRESH_COOKIE, '', {
      ...refreshCookieOptions(),
      maxAge: 0,
      expires: new Date(0),
    });
    if (hopped) clearHop(res);
    return noStore(res);
  }

  const target = redirectTarget(request, source, result.accessToken, hopped);
  if (target) {
    const res = NextResponse.redirect(target, 307);
    res.cookies.set(ACCESS_COOKIE, result.accessToken, accessCookieOptions());
    res.cookies.set(REFRESH_COOKIE, result.refreshToken, refreshCookieOptions());
    res.cookies.set(REFRESH_HOP_COOKIE, '1', refreshHopCookieOptions());
    return noStore(res);
  }

  request.cookies.set(ACCESS_COOKIE, result.accessToken);
  request.cookies.set(REFRESH_COOKIE, result.refreshToken);
  const res = NextResponse.next({ request: { headers: request.headers } });
  res.cookies.set(ACCESS_COOKIE, result.accessToken, accessCookieOptions());
  res.cookies.set(REFRESH_COOKIE, result.refreshToken, refreshCookieOptions());
  if (hopped) clearHop(res);
  return noStore(res);
}

/** where to send a page navigation so its rotated cookies arrive before the page renders, or null to refresh in place (see the loop guards) */
function redirectTarget(
  request: NextRequest,
  source: RefreshSource,
  accessToken: string,
  hopped: boolean,
): URL | null {
  if (!isDocumentNavigation(request)) return null;
  if (hopped) return null;
  if (source === 'grace') return null;
  if (accessTokenNeedsRefresh(accessToken, Math.floor(Date.now() / 1000))) return null;
  return sameOriginTarget(request.nextUrl);
}

/** same Expires-date reason as the session cookies above: Next drops a falsy `maxAge: 0` when it re-reads the proxy's cookies */
function clearHop(res: NextResponse): void {
  res.cookies.set(REFRESH_HOP_COOKIE, '', {
    ...refreshHopCookieOptions(),
    maxAge: 0,
    expires: new Date(0),
  });
}

export const config = {
  // every page and server action; never static files or Next internals
  matcher: ['/((?!_next/static|_next/image|favicon\\.ico|.*\\.[A-Za-z0-9]+$).*)'],
};
