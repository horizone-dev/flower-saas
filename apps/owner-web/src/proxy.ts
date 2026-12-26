import { NextResponse, type NextRequest } from 'next/server';
import { createApiClient } from '@flower/api-client';
import {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  accessCookieOptions,
  refreshCookieOptions,
} from '@/lib/session-cookies';
import { accessTokenNeedsRefresh, createSessionRefresher } from '@/lib/session-refresh';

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
  const result = await refreshSession(refreshToken, access ?? '');
  if (result.kind === 'unavailable') return NextResponse.next();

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
    return noStore(res);
  }

  request.cookies.set(ACCESS_COOKIE, result.accessToken);
  request.cookies.set(REFRESH_COOKIE, result.refreshToken);
  const res = NextResponse.next({ request: { headers: request.headers } });
  res.cookies.set(ACCESS_COOKIE, result.accessToken, accessCookieOptions());
  res.cookies.set(REFRESH_COOKIE, result.refreshToken, refreshCookieOptions());
  return noStore(res);
}

export const config = {
  // every page and server action; never static files or Next internals
  matcher: ['/((?!_next/static|_next/image|favicon\\.ico|.*\\.[A-Za-z0-9]+$).*)'],
};
