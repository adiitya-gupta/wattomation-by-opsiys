import type { SupabaseClient } from '@supabase/supabase-js'
import { sanitizeAlertText } from '@/lib/observability/alert-email'

export type AiReplyLogOutcome = 'failed' | 'skipped' | 'fallback_sent'

export interface AiReplyLogInput {
  accountId?: string | null
  conversationId?: string | null
  contactId?: string | null
  inboundWamid?: string | null
  outcome: AiReplyLogOutcome
  errorType: string
  reason: string
  attemptCount?: number
  fallbackSent?: boolean
  provider?: string | null
  model?: string | null
  metadata?: Record<string, unknown>
}

/**
 * Persist every failed, skipped, or fallback AI reply event in `ai_reply_logs`.
 * Scrubs any tokens/keys from `reason` and never throws into callers or breaks
 * test DB mocks that lack `ai_reply_logs`.
 */
export async function recordAiReplyLog(
  db: SupabaseClient | null | undefined,
  entry: AiReplyLogInput,
): Promise<void> {
  if (!db || typeof (db as unknown as { from?: unknown }).from !== 'function') {
    return
  }

  try {
    const tableHandle = db.from('ai_reply_logs') as unknown as {
      insert?: (payload: Record<string, unknown>) => Promise<{ error?: { message?: string } | null }>
    }
    if (!tableHandle || typeof tableHandle.insert !== 'function') {
      return
    }

    const { error } = await tableHandle.insert({
      account_id: entry.accountId ?? null,
      conversation_id: entry.conversationId ?? null,
      contact_id: entry.contactId ?? null,
      inbound_wamid: entry.inboundWamid ?? null,
      outcome: entry.outcome,
      error_type: sanitizeAlertText(entry.errorType, 100) || 'unknown_error',
      reason: sanitizeAlertText(entry.reason, 500) || 'No reason provided',
      attempt_count: entry.attemptCount ?? 1,
      fallback_sent: Boolean(entry.fallbackSent),
      provider: entry.provider ?? null,
      model: entry.model ?? null,
      metadata: entry.metadata ?? {},
    })

    if (error?.message) {
      console.warn('[ai reply log] insert failed:', sanitizeAlertText(error.message, 200))
    }
  } catch {
    // Non-blocking audit logger must never crash inbound webhook or auto-reply
  }
}
