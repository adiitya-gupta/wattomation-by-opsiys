import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { decrypt } from '@/lib/whatsapp/encryption'
import { verifyPhoneNumber } from '@/lib/whatsapp/meta-api'
import { loadAiConfig } from '@/lib/ai/config'
import { validateAiCredentials } from '@/lib/ai/validate'
import {
  sanitizeAlertText,
  sendAlertEmail,
  type SendAlertEmailArgs,
  type SendAlertEmailResult,
} from '@/lib/observability/alert-email'
import { normalizeSupabaseUrl } from '@/lib/supabase/normalize-url'

export interface SubsystemCheckResult {
  ok: boolean
  checkedCount: number
  failures: Array<{
    accountId?: string
    label: string
    error: string
  }>
}

export interface DailyHealthCheckReport {
  status: 'ok' | 'failed'
  database: SubsystemCheckResult
  whatsapp: SubsystemCheckResult
  ai: SubsystemCheckResult
  summary: string
  alertSent: boolean
  alertRateLimited?: boolean
  checkedAt: string
}

export interface DailyHealthDeps {
  db?: SupabaseClient
  verifyPhoneNumberFn?: typeof verifyPhoneNumber
  validateAiCredentialsFn?: typeof validateAiCredentials
  sendAlertEmailFn?: (args: SendAlertEmailArgs) => Promise<SendAlertEmailResult>
}

/**
 * Run a daily end-to-end health check of:
 *   1. Database (Supabase connectivity & required server env vars)
 *   2. WhatsApp token(s) (decryption + Meta Graph API phone verification)
 *   3. AI API config(s) (decryption + live ping via `validateAiCredentials`)
 *
 * Persists a summary row in `system_health_checks` and emails the owner
 * (at most once per hour per error type) if any check fails. Never logs or
 * stores tokens, API keys, or encryption keys.
 */
export async function runDailySystemHealthCheck(
  deps: DailyHealthDeps = {},
): Promise<DailyHealthCheckReport> {
  const checkedAt = new Date().toISOString()
  const verifyPhone = deps.verifyPhoneNumberFn ?? verifyPhoneNumber
  const validateAi = deps.validateAiCredentialsFn ?? validateAiCredentials
  const alertFn = deps.sendAlertEmailFn ?? sendAlertEmail

  const database: SubsystemCheckResult = { ok: true, checkedCount: 0, failures: [] }
  const whatsapp: SubsystemCheckResult = { ok: true, checkedCount: 0, failures: [] }
  const ai: SubsystemCheckResult = { ok: true, checkedCount: 0, failures: [] }

  let db: SupabaseClient | null = deps.db ?? null

  // ── 1. Database check ──────────────────────────────────────────
  if (!db) {
    try {
      const url = normalizeSupabaseUrl(
        process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL,
      )
      const serviceKey = (
        process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY
      )?.trim()
      if (!url || !serviceKey) {
        throw new Error('Missing Supabase server configuration')
      }
      db = supabaseAdmin()
    } catch (err) {
      database.ok = false
      database.failures.push({
        label: 'supabase_env',
        error: sanitizeAlertText(err, 250) || 'Database configuration error',
      })
    }
  }

  if (db && database.ok) {
    try {
      database.checkedCount = 1
      const { error } = await db.from('accounts').select('id').limit(1)
      if (error) {
        database.ok = false
        database.failures.push({
          label: 'supabase_query',
          error: sanitizeAlertText(error.message, 250),
        })
      }
    } catch (err) {
      database.ok = false
      database.failures.push({
        label: 'supabase_query',
        error: sanitizeAlertText(err, 250) || 'Database connectivity failed',
      })
    }
  }

  // ── 2. WhatsApp token check ────────────────────────────────────
  if (db && database.ok) {
    try {
      const { data: waRows, error: waErr } = await db
        .from('whatsapp_config')
        .select('account_id, phone_number_id, access_token, status')
        .eq('status', 'connected')

      if (waErr) {
        whatsapp.ok = false
        whatsapp.failures.push({
          label: 'whatsapp_config_query',
          error: sanitizeAlertText(waErr.message, 250),
        })
      } else {
        const rows = (waRows ?? []) as Array<{
          account_id: string
          phone_number_id: string | null
          access_token: string | null
          status: string
        }>

        for (const row of rows) {
          whatsapp.checkedCount++
          if (!row.phone_number_id || !row.access_token) {
            whatsapp.ok = false
            whatsapp.failures.push({
              accountId: row.account_id,
              label: `account:${row.account_id}`,
              error: 'Missing phone_number_id or encrypted access_token',
            })
            continue
          }

          let plainToken = ''
          try {
            plainToken = decrypt(row.access_token)
          } catch (decErr) {
            whatsapp.ok = false
            whatsapp.failures.push({
              accountId: row.account_id,
              label: `account:${row.account_id}`,
              error: `Token decryption failed: ${sanitizeAlertText(decErr, 180)}`,
            })
            continue
          }

          try {
            await verifyPhone({
              phoneNumberId: row.phone_number_id,
              accessToken: plainToken,
            })
          } catch (metaErr) {
            whatsapp.ok = false
            whatsapp.failures.push({
              accountId: row.account_id,
              label: `account:${row.account_id}`,
              error: sanitizeAlertText(metaErr, 250) || 'Meta token verification failed',
            })
          }
        }
      }
    } catch (err) {
      whatsapp.ok = false
      whatsapp.failures.push({
        label: 'whatsapp_check',
        error: sanitizeAlertText(err, 250) || 'WhatsApp health check error',
      })
    }
  } else if (!database.ok) {
    whatsapp.ok = false
    whatsapp.failures.push({
      label: 'whatsapp_check',
      error: 'Skipped because database check failed',
    })
  }

  // ── 3. AI API check ────────────────────────────────────────────
  if (db && database.ok) {
    try {
      const { data: aiRows, error: aiErr } = await db
        .from('ai_configs')
        .select('account_id, provider, model, is_active, auto_reply_enabled')
        .eq('is_active', true)
        .eq('auto_reply_enabled', true)

      if (aiErr) {
        ai.ok = false
        ai.failures.push({
          label: 'ai_configs_query',
          error: sanitizeAlertText(aiErr.message, 250),
        })
      } else {
        const rows = (aiRows ?? []) as Array<{
          account_id: string
          provider: string | null
          model: string | null
        }>

        for (const row of rows) {
          ai.checkedCount++
          try {
            const cfg = await loadAiConfig(db, row.account_id, {
              requireActive: true,
              requireDecryptedKey: true,
            })
            if (!cfg) {
              ai.ok = false
              ai.failures.push({
                accountId: row.account_id,
                label: `account:${row.account_id} (${row.provider ?? 'unknown'})`,
                error: 'AI config inactive or missing credentials',
              })
              continue
            }
            await validateAi(cfg)
          } catch (providerErr) {
            ai.ok = false
            ai.failures.push({
              accountId: row.account_id,
              label: `account:${row.account_id} (${row.provider ?? 'unknown'}/${row.model ?? 'unknown'})`,
              error: sanitizeAlertText(providerErr, 250) || 'AI API check failed',
            })
          }
        }
      }
    } catch (err) {
      ai.ok = false
      ai.failures.push({
        label: 'ai_check',
        error: sanitizeAlertText(err, 250) || 'AI health check error',
      })
    }
  } else if (!database.ok) {
    ai.ok = false
    ai.failures.push({
      label: 'ai_check',
      error: 'Skipped because database check failed',
    })
  }

  const allOk = database.ok && whatsapp.ok && ai.ok
  const status: 'ok' | 'failed' = allOk ? 'ok' : 'failed'

  const failedParts = [
    !database.ok ? `Database (${database.failures.map((f) => f.error).join('; ')})` : null,
    !whatsapp.ok ? `WhatsApp Token (${whatsapp.failures.map((f) => `${f.label}: ${f.error}`).join('; ')})` : null,
    !ai.ok ? `AI API (${ai.failures.map((f) => `${f.label}: ${f.error}`).join('; ')})` : null,
  ].filter(Boolean)

  const summary = allOk
    ? `All checks passed (db=${database.checkedCount}, whatsapp=${whatsapp.checkedCount}, ai=${ai.checkedCount})`
    : `Health check failed: ${failedParts.join(' | ')}`

  let alertSent = false
  let alertRateLimited = false

  if (!allOk) {
    const emailRes = await alertFn({
      db,
      errorType: 'daily_health_check',
      subject: '[Wattomation Alert] Daily Health Check Failed',
      text: [
        `Daily system health check failed at ${checkedAt}.`,
        '',
        `Database: ${database.ok ? 'OK' : `FAILED — ${database.failures.map((f) => `${f.label}: ${f.error}`).join('; ')}`}`,
        `WhatsApp Token: ${whatsapp.ok ? `OK (${whatsapp.checkedCount} checked)` : `FAILED — ${whatsapp.failures.map((f) => `${f.label}: ${f.error}`).join('; ')}`}`,
        `AI API: ${ai.ok ? `OK (${ai.checkedCount} checked)` : `FAILED — ${ai.failures.map((f) => `${f.label}: ${f.error}`).join('; ')}`}`,
        '',
        'Check your Wattomation settings / credentials (tokens and keys are never included in alerts).',
      ].join('\n'),
    })
    alertSent = emailRes.sent
    alertRateLimited = Boolean(emailRes.rateLimited)
  }

  if (db && database.ok) {
    try {
      const tableHandle = db.from('system_health_checks') as unknown as {
        insert?: (payload: Record<string, unknown>) => Promise<{ error?: { message?: string } | null }>
      }
      if (tableHandle && typeof tableHandle.insert === 'function') {
        await tableHandle.insert({
          status,
          database_ok: database.ok,
          whatsapp_ok: whatsapp.ok,
          ai_ok: ai.ok,
          summary: sanitizeAlertText(summary, 1000),
          details: { database, whatsapp, ai },
          alert_sent: alertSent,
          created_at: checkedAt,
        })
      }
    } catch {
      // Non-fatal
    }
  }

  return {
    status,
    database,
    whatsapp,
    ai,
    summary,
    alertSent,
    alertRateLimited,
    checkedAt,
  }
}
