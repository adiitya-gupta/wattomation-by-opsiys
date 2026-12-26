import type { SupabaseClient } from '@supabase/supabase-js'
import { getPlatformAdminEmails } from '@/lib/admin/auth'

const ONE_HOUR_MS = 60 * 60 * 1000
const EMAIL_TIMEOUT_MS = 8_000

/**
 * In-memory cooldown map keyed by `errorType`. Pairs with the DB
 * `claim_alert_email_slot` RPC so rate limits hold both within warm
 * containers and across cold serverless invocations.
 */
const lastSentByErrorType = new Map<string, number>()

/** Clear in-memory cooldown state (test helper). */
export function resetAlertEmailCooldownsForTest(): void {
  lastSentByErrorType.clear()
}

/**
 * Strip API keys, Bearer tokens, Meta EAAG/EAA... tokens, hex encryption keys,
 * and sensitive query params from any string before logging, persisting, or emailing.
 */
export function sanitizeAlertText(raw: unknown, maxLen = 500): string {
  const text =
    raw instanceof Error
      ? raw.message
      : typeof raw === 'string'
        ? raw
        : raw == null
          ? ''
          : String(raw)

  const scrubbed = text
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]')
    .replace(/\bre_[A-Za-z0-9_-]{8,}\b/g, 're_[REDACTED]')
    .replace(/\bEAA[A-Za-z0-9_-]{12,}\b/g, 'EAA[REDACTED]')
    .replace(/\bsbp_[A-Za-z0-9]{12,}\b/g, 'sbp_[REDACTED]')
    .replace(/([?&](?:access_token|token|key|secret|api_key|apikey)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\b[0-9a-f]{64}\b/gi, '[REDACTED_HEX]')
    .trim()

  return scrubbed.slice(0, maxLen)
}

/** Resolve recipient email addresses from env (`ALERT_EMAIL` / platform owner/admin emails). */
export function resolveAlertRecipients(): string[] {
  const candidates = [
    process.env.ALERT_EMAIL,
    process.env.OWNER_EMAIL,
    process.env.PLATFORM_OWNER_EMAIL,
    process.env.ADMIN_EMAIL,
  ]

  const out = new Set<string>()
  for (const raw of candidates) {
    if (!raw) continue
    for (const part of raw.split(',')) {
      const email = part.trim()
      if (email && email.includes('@')) out.add(email)
    }
  }

  if (out.size === 0) {
    for (const email of getPlatformAdminEmails()) {
      if (email && email.includes('@')) out.add(email)
    }
  }

  return Array.from(out)
}

export interface SendAlertEmailArgs {
  db?: SupabaseClient | null
  errorType: string
  subject: string
  text: string
  nowMs?: number
  cooldownMs?: number
}

export interface SendAlertEmailResult {
  sent: boolean
  rateLimited?: boolean
  skippedReason?: string
  provider?: 'resend' | 'brevo' | 'sendgrid' | 'webhook'
  recipients?: string[]
}

async function claimSlot(
  db: SupabaseClient | null | undefined,
  errorType: string,
  reason: string,
  nowMs: number,
  cooldownMs: number,
): Promise<boolean> {
  const lastMem = lastSentByErrorType.get(errorType)
  if (lastMem !== undefined && nowMs - lastMem < cooldownMs) {
    return false
  }

  if (db && typeof (db as unknown as { rpc?: unknown }).rpc === 'function') {
    try {
      const { data, error } = await db.rpc('claim_alert_email_slot', {
        p_error_type: errorType,
        p_cooldown_seconds: Math.max(1, Math.floor(cooldownMs / 1000)),
        p_reason: reason.slice(0, 500),
      })
      if (!error) {
        const claimed = data === true
        if (claimed) lastSentByErrorType.set(errorType, nowMs)
        return claimed
      }
    } catch {
      // Fall back to in-memory limiter if RPC is unavailable in mocks/unmigrated DB
    }
  }

  lastSentByErrorType.set(errorType, nowMs)
  return true
}

async function releaseSlot(
  db: SupabaseClient | null | undefined,
  errorType: string,
  prevMem: number | undefined,
): Promise<void> {
  if (prevMem === undefined) {
    lastSentByErrorType.delete(errorType)
  } else {
    lastSentByErrorType.set(errorType, prevMem)
  }
  if (db && typeof (db as unknown as { rpc?: unknown }).rpc === 'function') {
    try {
      await db.rpc('release_alert_email_slot', { p_error_type: errorType })
    } catch {
      // Best-effort cleanup
    }
  }
}

/**
 * Send an operational alert email (never contains tokens or API keys).
 * Enforces max 1 email per hour per `errorType` cleanly across DB and memory.
 */
export async function sendAlertEmail(
  args: SendAlertEmailArgs,
): Promise<SendAlertEmailResult> {
  const errorType = args.errorType.trim() || 'unknown_error'
  const nowMs = args.nowMs ?? Date.now()
  const cooldownMs = args.cooldownMs ?? ONE_HOUR_MS
  const safeSubject = sanitizeAlertText(args.subject, 160)
  const safeBody = sanitizeAlertText(args.text, 4000)

  const recipients = resolveAlertRecipients()
  if (recipients.length === 0) {
    return { sent: false, skippedReason: 'no_alert_recipients_configured' }
  }

  const resendKey = process.env.RESEND_API_KEY?.trim()
  const brevoKey = process.env.BREVO_API_KEY?.trim()
  const sendgridKey = process.env.SENDGRID_API_KEY?.trim()
  const webhookUrl = process.env.ALERT_WEBHOOK_URL?.trim()

  if (!resendKey && !brevoKey && !sendgridKey && !webhookUrl) {
    console.warn(
      `[alert-email] skipped (${errorType}): configure RESEND_API_KEY (or BREVO_API_KEY / SENDGRID_API_KEY / ALERT_WEBHOOK_URL) to deliver alert emails`,
    )
    return { sent: false, skippedReason: 'no_email_transport_configured', recipients }
  }

  const prevMem = lastSentByErrorType.get(errorType)
  const claimed = await claimSlot(args.db, errorType, safeSubject, nowMs, cooldownMs)
  if (!claimed) {
    return { sent: false, rateLimited: true, skippedReason: 'rate_limited_1h', recipients }
  }

  const fromEmail =
    process.env.ALERT_EMAIL_FROM?.trim() ||
    process.env.RESEND_FROM_EMAIL?.trim() ||
    'Wattomation Alerts <onboarding@resend.dev>'

  try {
    if (resendKey) {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${resendKey}`,
        },
        body: JSON.stringify({
          from: fromEmail,
          to: recipients,
          subject: safeSubject,
          text: safeBody,
        }),
        signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
      })
      if (!res.ok) {
        throw new Error(`Resend HTTP ${res.status}`)
      }
      return { sent: true, provider: 'resend', recipients }
    }

    if (brevoKey) {
      const senderMatch = /^(.*?)<([^>]+)>$/.exec(fromEmail)
      const senderEmail = senderMatch ? senderMatch[2].trim() : fromEmail
      const senderName = senderMatch ? senderMatch[1].trim() : 'Wattomation Alerts'
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'api-key': brevoKey,
        },
        body: JSON.stringify({
          sender: { name: senderName, email: senderEmail },
          to: recipients.map((email) => ({ email })),
          subject: safeSubject,
          textContent: safeBody,
        }),
        signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
      })
      if (!res.ok) {
        throw new Error(`Brevo HTTP ${res.status}`)
      }
      return { sent: true, provider: 'brevo', recipients }
    }

    if (sendgridKey) {
      const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sendgridKey}`,
        },
        body: JSON.stringify({
          personalizations: [{ to: recipients.map((email) => ({ email })) }],
          from: { email: fromEmail },
          subject: safeSubject,
          content: [{ type: 'text/plain', value: safeBody }],
        }),
        signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
      })
      if (!res.ok) {
        throw new Error(`SendGrid HTTP ${res.status}`)
      }
      return { sent: true, provider: 'sendgrid', recipients }
    }

    // ALERT_WEBHOOK_URL fallback
    const res = await fetch(webhookUrl!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        errorType,
        to: recipients,
        subject: safeSubject,
        text: safeBody,
        sentAt: new Date(nowMs).toISOString(),
      }),
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
    })
    if (!res.ok) {
      throw new Error(`Alert webhook HTTP ${res.status}`)
    }
    return { sent: true, provider: 'webhook', recipients }
  } catch (err) {
    await releaseSlot(args.db, errorType, prevMem)
    const msg = sanitizeAlertText(err, 200)
    console.warn(`[alert-email] delivery failed (${errorType}): ${msg}`)
    return { sent: false, skippedReason: msg || 'email_send_failed', recipients }
  }
}
