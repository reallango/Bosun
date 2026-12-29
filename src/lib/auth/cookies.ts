/** Attributes shared by the session cookies and the known-device cookie. */
export function cookieOptions(maxAge: number) {
  return {
    httpOnly: true,
    secure: process.env.COOKIE_SECURE === 'true',
    sameSite: 'strict' as const,
    path: '/',
    maxAge,
  };
}
