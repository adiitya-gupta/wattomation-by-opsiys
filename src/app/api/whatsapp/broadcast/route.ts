import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  sendTemplateMessage,
  sendTextMessage,
} from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder'
import { resolveTemplateRow } from '@/lib/whatsapp/template-body'
import { createBroadcastMessageTracker } from '@/lib/whatsapp/broadcast-messages'
import {
  sanitizePhoneForMeta,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

interface BroadcastResult {
  phone: string
  status: 'sent' | 'failed'
  whatsapp_message_id?: string
  sent_mode?: 'template' | 'text'
  error?: string
  error_code?: number | null
}

/**
 * Two input shapes are accepted:
 *
 *   NEW (preferred — supports per-recipient variable substitution):
 *     {
 *       recipients: Array<{ phone: string; params: string[] }>,
 *       template_name, template_language
 *     }
 *
 *   LEGACY (all phones receive the same params — kept so existing
 *   callers don't break):
 *     {
 *       phone_numbers: string[],
 *       template_params: string[],
 *       template_name, template_language
 *     }
 *
 * Previous implementation only supported the legacy shape, and the
 * sending hook was forced to ship every batch with `templateParams[0]`
 * — meaning every recipient got contact-0's personalization. The new
 * shape is what actually fixes that.
 */
interface NewRecipient {
  /** Optional CRM contact id — when provided (and verified within accountId),
   *  skips phone matching when logging the sent message into the Inbox. */
  contactId?: string
  phone: string
  /** Body variable values, one per {{N}}. Legacy field. */
  params?: string[]
  /**
   * Structured per-send values (header text variable, media URL
   * override, URL/COPY_CODE button values). When set, takes
   * precedence over `params` for the body too — see
   * sendTemplateMessage for the merge rules.
   */
  messageParams?: SendTimeParams
  /** Personalized message used when the contact is inside an open 24h window. */
  freeTextMessage?: string
  /** Optional rendered message string for results/audit. */
  finalMessage?: string
  /** Optional recipient row id when called for an existing broadcast recipient. */
  recipientRowId?: string
}

export async function POST(request: Request) {
  try {
    // Requires the 'agent' role — `canSendMessages` in lib/auth/roles is
    // explicit that running broadcasts is a write operation and that
    // viewers are read-only. Both sending via Meta and persisting the
    // outbound template messages into `conversations` / `messages` require
    // an active agent session scoped to this account.
    const { supabase, accountId, userId } = await requireRole('agent')

    // Per-user and per-account broadcast budget. Note: this limits how often a user
    // can *start* a campaign, not how many messages go out inside
    // one — the fan-out loop below runs without additional gating.
    const limit = await checkRateLimit(`broadcast:${accountId}:${userId}`, RATE_LIMITS.broadcast)
    if (!limit.success) {
      return rateLimitResponse(limit)
    }

    const body = await request.json()
    const {
      recipients: newRecipients,
      phone_numbers,
      template_name,
      template_language,
      template_params,
      mode,
    } = body
    const autoSessionMode = mode === 'auto_session'

    // Normalize to a list of {phone, params} regardless of shape.
    let recipients: NewRecipient[]
    if (Array.isArray(newRecipients) && newRecipients.length > 0) {
      recipients = newRecipients
    } else if (Array.isArray(phone_numbers) && phone_numbers.length > 0) {
      const shared: string[] = Array.isArray(template_params)
        ? template_params
        : []
      recipients = phone_numbers.map((phone: string) => ({
        phone,
        params: shared,
      }))
    } else {
      return NextResponse.json(
        {
          error:
            t('broadcast.recipientsRequired'),
        },
        { status: 400 }
      )
    }

    if (!template_name) {
      return NextResponse.json(
        { error: t('broadcast.templateNameRequired') },
        { status: 400 }
      )
    }

    const { data: config, error: configError } = await supabase
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
      .single()

    if (configError || !config) {
      return NextResponse.json(
        {
          error:
            t('common.whatsappNotConfiguredSetup'),
        },
        { status: 400 }
      )
    }

    const accessToken = decrypt(config.access_token)

    // Load the template row once so sendTemplateMessage can build
    // header + button components on each iteration. Loading inside
    // the loop would N+1 against Supabase for every recipient.
    // Guard against a malformed local row crashing every send in
    // the loop with the same opaque TypeError — fail loudly once.
    const resolvedTemplate = await resolveTemplateRow(
      supabase,
      accountId,
      template_name,
      template_language,
    )
    if (resolvedTemplate.malformed) {
      return NextResponse.json(
        {
          error:
            t('broadcast.templateMalformed'),
        },
        { status: 500 },
      )
    }
    const templateRow = resolvedTemplate.row

    const results: BroadcastResult[] = []
    let sentCount = 0
    let failedCount = 0

    const messageTracker = createBroadcastMessageTracker({
      db: supabase,
      accountId,
      userId,
      templateName: template_name,
      templateRow,
    })
    await messageTracker.preloadContacts(recipients.map((r) => r.contactId))

    // When `mode: 'auto_session'` is active and a recipient carries a
    // personalized free-text message, check which contacts currently have an
    // open 24-hour customer care session (last inbound customer message within 24h).
    const openSessionContactIds = new Set<string>()
    const hasFreeTextCandidates =
      autoSessionMode && recipients.some((r) => Boolean(r.freeTextMessage?.trim()))
    if (hasFreeTextCandidates) {
      const candidateIds = Array.from(
        new Set(
          recipients
            .map((r) => r.contactId)
            .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
        ),
      )
      if (candidateIds.length > 0) {
        const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        const { data: openConvs } = await supabase
          .from('conversations')
          .select('id, contact_id, messages!inner(created_at, sender_type)')
          .eq('account_id', accountId)
          .in('contact_id', candidateIds)
          .eq('messages.sender_type', 'customer')
          .gte('messages.created_at', cutoffIso)
        for (const c of (openConvs ?? []) as Array<{ contact_id: string }>) {
          if (c.contact_id) openSessionContactIds.add(c.contact_id)
        }
      }
    }

    const persistTasks: Promise<boolean>[] = []

    for (const recipient of recipients) {
      const sanitized = sanitizePhoneForMeta(recipient.phone)

      if (!isValidE164(sanitized)) {
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: t('broadcast.invalidPhoneFormat'),
        })
        failedCount++
        continue
      }

      const canUseFreeText =
        autoSessionMode &&
        Boolean(recipient.freeTextMessage?.trim()) &&
        Boolean(recipient.contactId && openSessionContactIds.has(recipient.contactId))

      // Retry with phone variants on "not in allowed list" so numbers
      // that differ only in a trunk-prefix 0 still reach recipients.
      const variants = phoneVariants(sanitized)
      let sentMessageId: string | null = null
      let workingPhone: string | null = null
      let lastError: string | null = null
      let lastErrorCode: number | null = null
      let usedFreeText = false

      for (const variant of variants) {
        try {
          const result = canUseFreeText
            ? await sendTextMessage({
                phoneNumberId: config.phone_number_id,
                accessToken,
                to: variant,
                text: recipient.freeTextMessage!.trim(),
              })
            : await sendTemplateMessage({
                phoneNumberId: config.phone_number_id,
                accessToken,
                to: variant,
                templateName: template_name,
                language: resolvedTemplate.language,
                template: templateRow ?? undefined,
                messageParams: recipient.messageParams,
                params: recipient.params ?? [],
              })
          sentMessageId = result.messageId
          workingPhone = variant
          lastError = null
          lastErrorCode = null
          usedFreeText = canUseFreeText
          break
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : t('common.unknownError')
          lastErrorCode =
            error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'number'
              ? (error as { code: number }).code
              : null
          if (!isRecipientNotAllowedError(errorMessage)) {
            lastError = errorMessage
            break
          }
          lastError = errorMessage
          // retry with next variant
        }
      }

      if (sentMessageId) {
        persistTasks.push(
          messageTracker.recordSentMessage({
            contactId: recipient.contactId,
            phone: recipient.phone,
            workingPhone,
            whatsappMessageId: sentMessageId,
            params: recipient.params,
            messageParams: recipient.messageParams,
            isFreeText: usedFreeText,
            textOverride: usedFreeText ? recipient.freeTextMessage : undefined,
          })
        )
        results.push({
          phone: recipient.phone,
          status: 'sent',
          whatsapp_message_id: sentMessageId,
          sent_mode: usedFreeText ? 'text' : 'template',
        })
        sentCount++
      } else {
        console.error(
          `Failed to send broadcast to ${recipient.phone}:`,
          lastError
        )
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: lastError || t('common.unknownError'),
          error_code: lastErrorCode,
        })
        failedCount++
      }
    }

    if (persistTasks.length > 0) {
      await Promise.allSettled(persistTasks)
    }

    return NextResponse.json({
      success: true,
      total: recipients.length,
      sent: sentCount,
      failed: failedCount,
      results,
    })
  } catch (error) {
    // requireRole throws Unauthorized/Forbidden; toErrorResponse maps
    // those to 401/403 and collapses anything else to a generic 500.
    console.error('Error in WhatsApp broadcast POST:', error)
    return toErrorResponse(error)
  }
}
