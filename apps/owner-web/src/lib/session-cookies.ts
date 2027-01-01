/**
 * The Owner Web session cookies: names and attributes, shared by the server-action/session helpers (`session.ts`) and the refreshing proxy
 * (`src/proxy.ts`), so a refreshed cookie is set exactly like one set at sign-in. No `next/headers` here: the proxy cannot use it.
 */
export const ACCESS_COOKIE = 'ow_access';
export const REFRESH_COOKIE = 'ow_refresh';

interface CookieOptions {
  httpOnly: true;
  secure: boolean;
  sameSite: 'lax';
  path: '/';
  maxAge: number;
}

const base = () =>
  ({
    httpOnly: true,
    secure: process.env['NODE_ENV'] === 'production',
    sameSite: 'lax',
    path: '/',
  }) as const;

/** the cookie outlives the token on purpose: an expired access token is still read, so the proxy knows to refresh it */
export const accessCookieOptions = (): CookieOptions => ({ ...base(), maxAge: 60 * 60 * 12 });
export const refreshCookieOptions = (): CookieOptions => ({ ...base(), maxAge: 60 * 60 * 24 * 30 });

/**
 * The proxy's 307 loop guard (`src/proxy.ts`): set on the redirect that delivers rotated cookies, so the follow-up request is never redirected
 * again — whatever happens to the session cookies. It holds no secret (`1`) and normally just expires by its own 20-second Max-Age (the
 * follow-up of a redirect carries a fresh access token, so it passes through untouched). The proxy clears it early only when a request that
 * still carries it is refreshed again (in place, or ending the session); until then it keeps a second redirect from happening.
 */
export const REFRESH_HOP_COOKIE = 'ow_refresh_hop';
export const refreshHopCookieOptions = (): CookieOptions => ({ ...base(), maxAge: 20 });
