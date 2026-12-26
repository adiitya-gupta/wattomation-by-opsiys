import { NextResponse } from 'next/server'
import { authenticateCronRequest } from '@/lib/cron/auth'
import { runDailySystemHealthCheck } from '@/lib/health/daily-check'

/**
 * Daily health check endpoint for Database, WhatsApp tokens, and AI API.
 * Invoked once daily by Vercel Cron (`vercel.json` -> `0 8 * * *`) or external
 * scheduler using `CRON_SECRET` / `AUTOMATION_CRON_SECRET`.
 */
export async function GET(request: Request) {
  const auth = authenticateCronRequest(request)
  if (!auth.authorized) {
    return auth.response!
  }

  const report = await runDailySystemHealthCheck()
  return NextResponse.json(report, { status: 200 })
}
