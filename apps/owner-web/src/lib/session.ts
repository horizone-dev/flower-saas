import { cookies } from 'next/headers';
import {
  ACCESS_COOKIE as ACCESS,
  REFRESH_COOKIE as REFRESH,
  accessCookieOptions,
  refreshCookieOptions,
} from './session-cookies';

/**
 * The Super Admin session is a first-party HttpOnly cookie (OD1) — never shared
 * with the tenant apps, its own base URL. Phase 1 stores the access + refresh
 * tokens directly; a later phase swaps to an opaque server session id.
 * The access token is refreshed by `src/proxy.ts` before it expires.
 */

export async function getAccessToken(): Promise<string | null> {
  return (await cookies()).get(ACCESS)?.value ?? null;
}

export async function getRefreshToken(): Promise<string | null> {
  return (await cookies()).get(REFRESH)?.value ?? null;
}

export async function setSession(accessToken: string, refreshToken?: string): Promise<void> {
  const jar = await cookies();
  jar.set(ACCESS, accessToken, accessCookieOptions());
  if (refreshToken) jar.set(REFRESH, refreshToken, refreshCookieOptions());
}

export async function clearSession(): Promise<void> {
  const jar = await cookies();
  jar.delete(ACCESS);
  jar.delete(REFRESH);
}
