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
