import type { AuthorizeFn } from '@mintcd/sync-engine/server'

// Demo fail-closed authorization policy verifying an HttpOnly session cookie.
// In production, verify a signed JWT or server-side session token instead of a plain cookie value.
export const authorize: AuthorizeFn = (request, operation) => {
  const cookie = request.headers.get('cookie') ?? ''
  const match = /(?:^|;\s*)sync_demo_scope=([^;]+)/.exec(cookie)
  if (!match) return false
  return decodeURIComponent(match[1]) === operation.scope
}
