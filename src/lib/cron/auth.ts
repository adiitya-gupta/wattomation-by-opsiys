import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'

export interface CronAuthResult {
  authorized: boolean
  response?: NextResponse
}

/**
 * Extract cron secret from incoming request.
 * Supports both `x-cron-secret` custom header and standard
 * `Authorization: Bearer <secret>` header.
 */
export function extractCronSecret(request: Request): string {
  const directHeader = request.headers.get('x-cron-secret')
  if (directHeader && directHeader.trim()) {
    return directHeader.trim()
  }

  const authHeader = request.headers.get('authorization')
  if (authHeader && authHeader.trim()) {
    const trimmed = authHeader.trim()
    if (trimmed.toLowerCase().startsWith('bearer ')) {
      return trimmed.slice(7).trim()
    }
    return trimmed
  }

  return ''
}

/**
 * Authenticate a scheduled cron request against `AUTOMATION_CRON_SECRET`
 * (or Vercel Cron's `CRON_SECRET`).
 *
 * Security:
 * - 503 Service Unavailable if no cron secret is set in environment.
 * - 401 Unauthorized if secret is absent or mismatched.
 * - Constant-time comparison using `crypto.timingSafeEqual` to prevent timing attacks.
 */
export function authenticateCronRequest(request: Request): CronAuthResult {
  const candidates = [
    process.env.AUTOMATION_CRON_SECRET?.trim(),
    process.env.CRON_SECRET?.trim(),
  ].filter((v): v is string => Boolean(v))

  if (candidates.length === 0) {
    return {
      authorized: false,
      response: NextResponse.json({ error: 'cron not configured' }, { status: 503 }),
    }
  }

  const supplied = extractCronSecret(request)
  const suppliedBuf = Buffer.from(supplied)

  const authorized = candidates.some((expected) => {
    const expectedBuf = Buffer.from(expected)
    return (
      suppliedBuf.length > 0 &&
      suppliedBuf.length === expectedBuf.length &&
      timingSafeEqual(suppliedBuf, expectedBuf)
    )
  })

  if (!authorized) {
    return {
      authorized: false,
      response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    }
  }

  return { authorized: true }
}
