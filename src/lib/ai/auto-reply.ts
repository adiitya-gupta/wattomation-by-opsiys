import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt, autoReplyMaxOutputTokens } from './defaults'
import { buildHandoffSummary } from './handoff'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import type { AiConfig, AiUsage, ChatMessage, ConversationMode } from './types'
import {
  engineSendText,
  loadAccountMetaCredentials,
  type MetaCredentials,
  type PreloadedContact,
} from '@/lib/flows/meta-send'
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { checkAccountQuota, incrementAccountUsage } from '@/lib/billing/quota'
import {
  processConversationFlow,
  type LeadQualificationRecord,
} from './flow-manager'
import { AiError } from './types'
import { recordAiReplyLog } from './reply-logs'
import { sanitizeAlertText, sendAlertEmail } from '@/lib/observability/alert-email'

export const DEFAULT_SIMPLE_FALLBACK_REPLY =
  "Thanks for your message! I'm experiencing a brief technical delay right now — our team has been notified and will reply to you shortly."

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function classifyAiErrorType(err: unknown): string {
  if (err instanceof AiError || (err && typeof err === 'object' && 'code' in err)) {
    const code = String((err as { code?: unknown }).code ?? '').toLowerCase()
    if (code === 'rate_limited') return 'ai_rate_limited'
    if (code === 'invalid_key') return 'ai_invalid_key'
    if (code === 'timeout') return 'ai_timeout'
    if (code === 'network_error') return 'ai_network_error'
    if (code === 'unsupported_provider') return 'ai_unsupported_provider'
    if (code) return `ai_${code}`
  }
  const msg = sanitizeAlertText(err).toLowerCase()
  if (msg.includes('429') || msg.includes('rate limit') || msg.includes('quota')) {
    return 'ai_rate_limited'
  }
  if (msg.includes('timeout')) return 'ai_timeout'
  if (msg.includes('401') || msg.includes('403') || msg.includes('invalid') && msg.includes('key')) {
    return 'ai_invalid_key'
  }
  return 'ai_provider_error'
}

export function resolveSimpleFallbackReply(config?: AiConfig | null): string {
  const configured = config?.messageTemplates?.fallback?.trim()
  if (configured) return configured
  const envFallback = process.env.AI_FALLBACK_REPLY?.trim()
  if (envFallback) return envFallback
  return DEFAULT_SIMPLE_FALLBACK_REPLY
}

export interface AutoReplyTimingTrace {
  webhookArrivalWallMs?: number
  webhookPerfStartMs?: number
  sigMs?: number
  tenantMs?: number
  inboundDbMs?: number
  flowsAutomationsMs?: number
  [key: string]: number | undefined
}

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId?: string
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string
  /**
   * Whether a prior automation step has already generated a customer-facing
   * reply for this inbound message. When true, AI stands down to prevent
   * double-replying.
   */
  automationReplied?: boolean
  /** Account-level conversation mode */
  conversationMode?: ConversationMode
  /** When true, forces AI generation even in automation_first mode (used by Handover to AI action) */
  forceAiReply?: boolean
  /** Optional preloaded state from webhook/automation engine to eliminate redundant DB round-trips */
  preloadedConfig?: AiConfig | null
  preloadedContact?: PreloadedContact | null
  preloadedConversation?: {
    assigned_agent_id?: string | null
    ai_autoreply_disabled?: boolean | null
    ai_reply_count?: number | null
  } | null
  preloadedCredentials?: MetaCredentials | null
  preloadedMessages?: ChatMessage[] | null
  preloadedBotMessages?: Array<{
    id: string
    content_text: string | null
    created_at: string
    status?: string | null
    replied_to_wamid?: string | null
  }> | null
  preloadedQualification?: LeadQualificationRecord | null
  preloadedKnowledge?: string[] | null
  preloadedQuota?: { allowed: boolean; reason?: string } | null
  preloadedRateLimitOk?: boolean | null
  preloadedAutomations?: Array<{ id: string; trigger_type?: string | null; trigger_config?: unknown }> | null
  /** Optional collector for non-blocking background telemetry/writes awaited by after() */
  deferredTasks?: Promise<unknown>[]
  /** Optional stage timing collector for structured E2E latency telemetry */
  timingTrace?: AutoReplyTimingTrace
  /** Optional retry backoff override in ms (defaults to 400ms outside Vitest, 0ms in tests). */
  retryDelayMs?: number
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - an automation already replied to this message
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
/**
 * Check whether the given account is the official OPSIYS account.
 * The consultative OPSIYS sales persona and agency pitch run ONLY for the
 * official OPSIYS account (configured via OPSIYS_ACCOUNT_ID).
 * Every other paying tenant generates replies using their own business
 * instructions, knowledge base documents, and model settings.
 */
export function isOpsiysAccount(accountId: string): boolean {
  const configured = process.env.OPSIYS_ACCOUNT_ID?.trim()
  if (!configured) return false
  return accountId === configured
}

/**
 * In-flight lock per `(conversationId, inboundMessageId)` to prevent
 * concurrent double replies for the exact same inbound WhatsApp message
 * while generation/sending is in progress.
 */
const inFlightInboundWamids = new Set<string>()

export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const tStart = performance.now()
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    automationReplied,
    conversationMode: callerMode,
    forceAiReply,
    preloadedConfig,
    preloadedContact,
    preloadedConversation,
    preloadedCredentials,
    preloadedMessages,
    preloadedBotMessages,
    preloadedQualification,
    preloadedKnowledge,
    preloadedQuota,
    preloadedRateLimitOk,
    preloadedAutomations,
    deferredTasks,
    timingTrace,
    retryDelayMs: callerRetryDelayMs,
  } = args

  const retryDelayMs = callerRetryDelayMs ?? (process.env.VITEST ? 0 : 400)
  let db: ReturnType<typeof supabaseAdmin> | null = null

  const saveAndMaybeFinish = async (
    task: Promise<unknown>,
  ): Promise<void> => {
    if (deferredTasks) {
      deferredTasks.push(task)
    } else {
      await task
    }
  }

  const logSkip = async (
    errorType: string,
    reason: string,
    extra: {
      provider?: string | null
      model?: string | null
      metadata?: Record<string, unknown>
    } = {},
  ): Promise<void> => {
    await saveAndMaybeFinish(
      recordAiReplyLog(db, {
        accountId,
        conversationId,
        contactId,
        inboundWamid: inboundMessageId ?? null,
        outcome: 'skipped',
        errorType,
        reason,
        provider: extra.provider ?? null,
        model: extra.model ?? null,
        metadata: extra.metadata,
      }),
    )
  }

  const logAndAlertFailure = async (args: {
    errorType: string
    reason: string
    attemptCount?: number
    fallbackSent?: boolean
    provider?: string | null
    model?: string | null
    metadata?: Record<string, unknown>
  }): Promise<void> => {
    const cleanReason = sanitizeAlertText(args.reason, 450) || 'Unknown error'
    const logPromise = recordAiReplyLog(db, {
      accountId,
      conversationId,
      contactId,
      inboundWamid: inboundMessageId ?? null,
      outcome: 'failed',
      errorType: args.errorType,
      reason: cleanReason,
      attemptCount: args.attemptCount ?? 1,
      fallbackSent: Boolean(args.fallbackSent),
      provider: args.provider ?? null,
      model: args.model ?? null,
      metadata: args.metadata,
    })

    const alertPromise = sendAlertEmail({
      db,
      errorType: args.errorType,
      subject: `[Wattomation Alert] WhatsApp Reply Failure (${args.errorType})`,
      text: [
        `WhatsApp AI auto-reply failed or fell back.`,
        '',
        `Account ID: ${accountId}`,
        `Conversation ID: ${conversationId}`,
        `Inbound WAMID: ${inboundMessageId ?? 'none'}`,
        `Error Type: ${args.errorType}`,
        `Attempts: ${args.attemptCount ?? 1}`,
        `Fallback Reply Sent: ${args.fallbackSent ? 'Yes' : 'No'}`,
        `Reason: ${cleanReason}`,
      ].join('\n'),
    })

    await saveAndMaybeFinish(Promise.allSettled([logPromise, alertPromise]))
  }

  const wamidLockKey = inboundMessageId ? `${conversationId}:${inboundMessageId}` : null
  if (wamidLockKey) {
    if (inFlightInboundWamids.has(wamidLockKey)) {
      console.info(
        `[ai auto-reply] skipping: inbound message ${inboundMessageId} is already being processed in conversation ${conversationId}`,
      )
      await logSkip('already_processing_wamid', `Inbound wamid ${inboundMessageId} is already in flight`)
      return
    }
    inFlightInboundWamids.add(wamidLockKey)
  }

  try {
    db = supabaseAdmin()

    if (automationReplied) {
      console.info(`[ai auto-reply] skipping: message was already answered by an automation`)
      await logSkip('automation_replied', 'Inbound message was already answered by an automation')
      return
    }

    const tConfigStart = performance.now()
    const config =
      preloadedConfig !== undefined
        ? preloadedConfig
        : await loadAiConfig(db, accountId)
    const configLoadMs = performance.now() - tConfigStart

    if (!config || !config.autoReplyEnabled) {
      console.info(`[ai auto-reply] skipping: account ${accountId} auto-reply is disabled or config missing`)
      await logSkip('auto_reply_disabled', 'Account AI auto-reply is disabled or config is missing')
      return
    }

    // Fetch any un-preloaded conversation/context/quota/contact/rate-limit/knowledge in a single parallel batch
    const preloadedUserMsg =
      preloadedMessages && preloadedMessages.length > 0
        ? latestUserMessage(preloadedMessages)
        : null

    let botMsgsQuery = db
      .from('messages')
      .select('id, content_text, status, replied_to_wamid, created_at')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'bot')
    if (typeof (botMsgsQuery as unknown as { neq?: unknown }).neq === 'function') {
      botMsgsQuery = botMsgsQuery.neq('status', 'failed')
    }

    const [
      convRes,
      botMsgsRes,
      messages,
      tokenQuota,
      contactRes,
      acctLimit,
      prefetchedKnowledge,
    ] = await Promise.all([
      preloadedConversation
        ? Promise.resolve({ data: preloadedConversation, error: null })
        : db
          .from('conversations')
          .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
          .eq('id', conversationId)
          .maybeSingle(),
      preloadedBotMessages
        ? Promise.resolve({ data: preloadedBotMessages, error: null })
        : botMsgsQuery
          .order('created_at', { ascending: false })
          .limit(25),
      preloadedMessages
        ? Promise.resolve(preloadedMessages)
        : buildConversationContext(db, conversationId),
      preloadedQuota
        ? Promise.resolve(preloadedQuota)
        : checkAccountQuota(db, accountId, 'ai_tokens'),
      preloadedContact
        ? Promise.resolve({ data: preloadedContact, error: null })
        : db
          .from('contacts')
          .select('name, phone')
          .eq('id', contactId)
          .maybeSingle(),
      preloadedRateLimitOk === true
        ? Promise.resolve({ success: true })
        : checkRateLimit(`ai-autoreply:${accountId}`, RATE_LIMITS.aiAutoReplyAccount),
      preloadedKnowledge !== undefined && preloadedKnowledge !== null
        ? Promise.resolve(preloadedKnowledge)
        : preloadedUserMsg !== null
          ? retrieveKnowledge(db, accountId, config, preloadedUserMsg)
          : Promise.resolve(null as string[] | null),
    ])

    const conv = convRes.data
    const convErr = convRes.error
    if (convErr || !conv) {
      console.warn(`[ai auto-reply] skipping: conversation ${conversationId} query failed or not found:`, sanitizeAlertText(convErr))
      await logSkip('conversation_not_found', convErr ? sanitizeAlertText(convErr) : 'Conversation not found')
      return
    }
    if (conv.assigned_agent_id) {
      console.info(`[ai auto-reply] skipping: conversation ${conversationId} is owned by human agent ${conv.assigned_agent_id}`)
      await logSkip('human_assigned', `Conversation is assigned to human agent ${conv.assigned_agent_id}`)
      return
    }

    const botMessages = (
      (botMsgsRes.data || []) as Array<{
        id: string
        content_text: string | null
        created_at: string
        status?: string | null
        replied_to_wamid?: string | null
      }>
    ).filter((m) => m.status !== 'failed')

    // Deduplicate strictly by inbound WhatsApp message ID (wamid) so the same
    // customer message never triggers a second reply, while every genuinely
    // new customer message is always answered even if reply text repeats.
    if (
      inboundMessageId &&
      botMessages.some((m) => m.replied_to_wamid === inboundMessageId)
    ) {
      console.info(
        `[ai auto-reply] skipping: inbound message ${inboundMessageId} already has a bot reply in conversation ${conversationId}`,
      )
      await logSkip('already_replied_wamid', `Inbound wamid ${inboundMessageId} already received a bot reply`)
      return
    }

    const lastBotMsg = botMessages[0]
    const lastBotTime = lastBotMsg?.created_at ? new Date(lastBotMsg.created_at).getTime() : 0
    const timeSinceLastBot = lastBotTime > 0 ? Date.now() - lastBotTime : Infinity

    // Interaction cycle evaluation:
    // A new cycle starts if forced (e.g. handover_to_ai) OR if the conversation has been inactive for >= 24h
    const CYCLE_INACTIVITY_MS = (Number(process.env.AI_CYCLE_INACTIVITY_HOURS) || 24) * 3600 * 1000
    const isNewCycle = Boolean(forceAiReply) || (lastBotTime > 0 && timeSinceLastBot >= CYCLE_INACTIVITY_MS)

    let cycleResetPromise: Promise<unknown> | null = null
    const existingReplyCount = conv.ai_reply_count ?? 0
    if (isNewCycle && (existingReplyCount > 0 || conv.ai_autoreply_disabled)) {
      console.info(
        `[ai auto-reply] starting new interaction cycle for conversation ${conversationId} (timeSinceLastBot: ${timeSinceLastBot === Infinity ? 'none' : Math.round(timeSinceLastBot / 1000) + 's'}, force: ${Boolean(forceAiReply)})`,
      )
      // Run cycle reset concurrently with prompt/inference and await before claim_ai_reply_slot
      cycleResetPromise = Promise.resolve(
        db
          .from('conversations')
          .update({
            ai_reply_count: 0,
            ai_autoreply_disabled: false,
            ai_handoff_summary: null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', conversationId),
      )

      conv.ai_reply_count = 0
      conv.ai_autoreply_disabled = false
    }

    if (conv.ai_autoreply_disabled) {
      console.info(`[ai auto-reply] skipping: auto-reply is disabled for conversation ${conversationId} (prior handoff in active cycle)`)
      await logSkip('conversation_autoreply_disabled', 'Auto-reply is disabled on this conversation (prior handoff in active cycle)')
      return
    }

    if ((conv.ai_reply_count ?? 0) >= config.autoReplyMaxPerConversation) {
      const capReason = `Conversation reached active cycle cap (${conv.ai_reply_count}/${config.autoReplyMaxPerConversation})`
      console.info(
        `[ai auto-reply] skipping: conversation ${conversationId} reached cap (${conv.ai_reply_count}/${config.autoReplyMaxPerConversation}) in active cycle (last bot reply was ${timeSinceLastBot === Infinity ? 'unknown' : Math.round(timeSinceLastBot / 60000) + 'm'} ago)`,
      )
      await logSkip('conversation_cap_reached', capReason, {
        provider: config.provider,
        model: config.model,
        metadata: { ai_reply_count: conv.ai_reply_count, max: config.autoReplyMaxPerConversation },
      })
      return
    }

    if (messages.length === 0) {
      console.info(`[ai auto-reply] skipping: conversation ${conversationId} has no message history`)
      await logSkip('no_message_history', 'Conversation has no text message history to reply to')
      return
    }

    // Check token quota (retry once if hit, then fall back cleanly instead of ghosting)
    let limitFailure: { errorType: string; reason: string; attempts: number } | null = null
    if (!tokenQuota.allowed) {
      await sleepMs(retryDelayMs)
      const retryQuota = preloadedQuota
        ? preloadedQuota
        : await checkAccountQuota(db, accountId, 'ai_tokens')
      if (!retryQuota.allowed) {
        const quotaReason = retryQuota.reason || 'Account exceeded AI token quota'
        console.warn(`[ai auto-reply] account ${accountId} exceeded AI token quota after retry: ${sanitizeAlertText(quotaReason)}`)
        limitFailure = {
          errorType: 'ai_token_quota_exceeded',
          reason: quotaReason,
          attempts: 2,
        }
      }
    }

    // In automation_first mode, check whether this conversation was explicitly handed over to AI.
    // If not handed over and not forceAiReply, active conversational automations take priority.
    const effectiveMode = callerMode ?? config.conversationMode ?? 'ai_agent'
    if (effectiveMode === 'automation_first' && !forceAiReply) {
      const qualRow = preloadedQualification
        ? preloadedQualification
        : (
          await db
            .from('ai_lead_qualifications')
            .select('state')
            .eq('conversation_id', conversationId)
            .maybeSingle()
        ).data
      const isAlreadyHandedOver =
        typeof qualRow?.state === 'string' &&
        qualRow.state.length > 0 &&
        qualRow.state !== 'HUMAN_HANDOFF' &&
        qualRow.state !== 'MEETING_CANCELLED'

      if (!isAlreadyHandedOver) {
        const autoResponders = preloadedAutomations
          ? preloadedAutomations.filter(
            (a) =>
              a.trigger_type === 'new_message_received' ||
              a.trigger_type === 'keyword_match',
          )
          : (
            await db
              .from('automations')
              .select('id, trigger_type, trigger_config')
              .eq('account_id', accountId)
              .eq('is_active', true)
              .in('trigger_type', ['new_message_received', 'keyword_match'])
          ).data

        if (autoResponders && autoResponders.length > 0) {
          const hasCatchAll = autoResponders.some(
            (a) => a.trigger_type === 'new_message_received' || !a.trigger_type,
          )
          if (hasCatchAll) {
            console.info(`[ai auto-reply] skipping: account ${accountId} has active new_message_received automation in automation_first mode`)
            await logSkip('automation_first_skipped', 'Active new_message_received automation owns reply in automation_first mode')
            return
          }

          // Check if any keyword automation matches the latest user turn from already loaded messages
          const userText = (latestUserMessage(messages) || '').toLowerCase()
          const matchesKeyword = autoResponders.some((a) => {
            if (a.trigger_type !== 'keyword_match') return false
            const cfg = a.trigger_config as { keywords?: string[] } | undefined
            if (!cfg?.keywords || cfg.keywords.length === 0) return true
            return cfg.keywords.some((k) => userText.includes(k.toLowerCase()))
          })

          if (matchesKeyword) {
            console.info(`[ai auto-reply] skipping: incoming message matched active keyword automation in automation_first mode`)
            await logSkip('automation_first_skipped', 'Incoming message matched keyword automation in automation_first mode')
            return
          }
        }
      }
    }

    if (!limitFailure && !acctLimit.success) {
      await sleepMs(retryDelayMs)
      const retryLimit = preloadedRateLimitOk === true
        ? { success: true }
        : await checkRateLimit(`ai-autoreply:${accountId}`, RATE_LIMITS.aiAutoReplyAccount)
      if (!retryLimit.success) {
        console.warn(`[ai auto-reply] account ${accountId} hit the per-account rate limit after retry — sending fallback reply.`)
        limitFailure = {
          errorType: 'ai_rate_limit_exceeded',
          reason: 'Account AI auto-reply rate limit exceeded',
          attempts: 2,
        }
      }
    }

    // Fire typing indicator asynchronously only after all eligibility gates pass
    if (inboundMessageId) {
      void showTypingIndicator(
        db,
        accountId,
        inboundMessageId,
        preloadedCredentials ?? undefined,
      ).catch((err) => console.warn('[ai auto-reply] typing indicator send failed:', sanitizeAlertText(err)))
    }

    const tPreDb = performance.now() - tStart
    const contactRow = (contactRes?.data as PreloadedContact | null) || null
    const maxOutputTokens = autoReplyMaxOutputTokens()

    let text = ''
    let handoff = false
    let usage: AiUsage | null = null
    let pendingFlowPersist: Promise<void> | undefined
    let llmTimings: { promptBuildMs: number; llmMs: number; promptChars: number } | null = null
    let tKnowledge = 0
    let tGen = 0
    let usedFallbackReply = false

    if (limitFailure) {
      text = resolveSimpleFallbackReply(config)
      usedFallbackReply = true
      await logAndAlertFailure({
        errorType: limitFailure.errorType,
        reason: limitFailure.reason,
        attemptCount: limitFailure.attempts,
        fallbackSent: true,
        provider: config.provider,
        model: config.model,
      })
    } else {
      // Ground the reply in the account's knowledge base if not prefetched
      const tKnowledgeStart = performance.now()
      const knowledge =
        prefetchedKnowledge !== null
          ? prefetchedKnowledge
          : await retrieveKnowledge(db, accountId, config, latestUserMessage(messages))
      tKnowledge =
        prefetchedKnowledge !== null ? 0 : performance.now() - tKnowledgeStart

      const tGenStart = performance.now()
      try {
        const flowResult = await processConversationFlow({
          db,
          accountId,
          conversationId,
          contactId,
          messages,
          config,
          contactName: contactRow?.name || null,
          contactPhone: contactRow?.phone || null,
          preloadedQualification,
          knowledge,
          deferPersist: true,
          maxTokens: maxOutputTokens,
          onLlmTiming: (t) => {
            llmTimings = t
          },
        })
        text = flowResult.text
        handoff = flowResult.handoff
        usage = flowResult.usage ?? null
        pendingFlowPersist = flowResult.pendingPersist
      } catch (flowErr) {
        const firstErrType = classifyAiErrorType(flowErr)
        console.warn(
          `[ai auto-reply] AI attempt 1 failed (${firstErrType}), retrying once: ${sanitizeAlertText(flowErr)}`,
        )
        await sleepMs(retryDelayMs)

        try {
          const fallbackPromptStart = performance.now()
          const systemPrompt = buildSystemPrompt({
            userPrompt: config.systemPrompt,
            mode: 'auto_reply',
            knowledge,
          })
          const fallbackPromptMs = performance.now() - fallbackPromptStart
          const fallbackLlmStart = performance.now()
          const gen = await generateReply({
            config,
            systemPrompt,
            messages,
            maxTokens: maxOutputTokens,
          })
          llmTimings = {
            promptBuildMs: Math.round(fallbackPromptMs),
            llmMs: Math.round(performance.now() - fallbackLlmStart),
            promptChars: systemPrompt.length,
          }
          text = gen.text
          handoff = gen.handoff
          usage = gen.usage
        } catch (retryErr) {
          const retryErrType = classifyAiErrorType(retryErr)
          const safeReason =
            sanitizeAlertText(retryErr) ||
            sanitizeAlertText(flowErr) ||
            'AI reply generation failed'
          console.error(
            `[ai auto-reply] AI retry failed (${retryErrType}); sending fallback reply: ${safeReason}`,
          )
          text = resolveSimpleFallbackReply(config)
          usedFallbackReply = true
          await logAndAlertFailure({
            errorType: retryErrType,
            reason: safeReason,
            attemptCount: 2,
            fallbackSent: true,
            provider: config.provider,
            model: config.model,
          })
        }
      }
      tGen = performance.now() - tGenStart

      if (!handoff && !text.trim()) {
        text = resolveSimpleFallbackReply(config)
        usedFallbackReply = true
        await logAndAlertFailure({
          errorType: 'empty_ai_response',
          reason: 'AI returned an empty reply without handoff',
          attemptCount: 2,
          fallbackSent: true,
          provider: config.provider,
          model: config.model,
        })
      }
    }

    // Record token spend asynchronously and ensure after() drains it cleanly
    const usageLogPromise = logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })
    if (deferredTasks) {
      deferredTasks.push(usageLogPromise)
    } else {
      void usageLogPromise
    }

    if (usage) {
      const incPromise = incrementAccountUsage(db, accountId, {
        aiTokens: (usage.promptTokens || 0) + (usage.completionTokens || 0),
      })
      if (deferredTasks) {
        deferredTasks.push(incPromise)
      } else {
        void incPromise
      }
    }

    let senderUserId: string = configOwnerUserId || ''
    if (!senderUserId) {
      const { data: adminProfile } = await db
        .from('profiles')
        .select('user_id')
        .eq('account_id', accountId)
        .limit(1)
        .maybeSingle()
      senderUserId = (adminProfile?.user_id as string | undefined) || '00000000-0000-0000-0000-000000000000'
    }

    if (handoff || !text) {
      if (cycleResetPromise) await cycleResetPromise
      if (pendingFlowPersist) await pendingFlowPersist
      console.info(`[ai auto-reply] handing off conversation ${conversationId} to human (handoff=${handoff}, emptyText=${!text})`)
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      })
      const update: Record<string, unknown> = {
        ai_autoreply_disabled: true,
        ai_handoff_summary: summary,
      }
      // Only set the assignee when a target is configured AND the thread
      // isn't already owned — never stomp an existing human assignment.
      if (config.handoffAgentId && !conv.assigned_agent_id) {
        update.assigned_agent_id = config.handoffAgentId
      }
      await db.from('conversations').update(update).eq('id', conversationId)

      // Send the parting/handoff message if one was generated (e.g. opt-out confirmation or handoff notice)
      if (text && text.trim()) {
        try {
          await engineSendText({
            accountId,
            userId: senderUserId,
            conversationId,
            contactId,
            text,
            aiGenerated: true,
            preloadedContact: contactRow,
            conversationVerified: Boolean(preloadedConversation),
            preloadedCredentials: preloadedCredentials ?? undefined,
            repliedToWamid: inboundMessageId,
          })
        } catch (sendErr) {
          console.warn('[ai auto-reply] failed to send handoff message:', sanitizeAlertText(sendErr))
          await logAndAlertFailure({
            errorType: 'outbound_send_failed',
            reason: `Handoff message send failed: ${sanitizeAlertText(sendErr)}`,
            provider: config.provider,
            model: config.model,
          })
        }
      }
      return
    }

    // Ensure any 24h cycle reset finished before claiming an atomic reply slot
    if (cycleResetPromise) {
      await cycleResetPromise
    }

    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', sanitizeAlertText(claimErr))
      await logAndAlertFailure({
        errorType: 'claim_reply_slot_error',
        reason: sanitizeAlertText(claimErr) || 'claim_ai_reply_slot RPC failed',
        provider: config.provider,
        model: config.model,
      })
      return
    }
    if (claimed !== true) {
      console.warn(`[ai auto-reply] skipping: lost cap race for conversation ${conversationId}`)
      await logSkip('cap_race_lost', 'Lost concurrent claim_ai_reply_slot race', {
        provider: config.provider,
        model: config.model,
      })
      return
    }

    console.info(`[ai auto-reply] sending ${usedFallbackReply ? 'fallback' : 'generated'} reply (${text.length} chars) to conversation ${conversationId}`)
    const tOutboundStart = performance.now()
    let whatsappApiMs = 0
    try {
      await Promise.all([
        engineSendText({
          accountId,
          userId: senderUserId,
          conversationId,
          contactId,
          text,
          aiGenerated: !usedFallbackReply,
          preloadedContact: contactRow,
          conversationVerified: Boolean(preloadedConversation),
          preloadedCredentials: preloadedCredentials ?? undefined,
          repliedToWamid: inboundMessageId,
          onMetaAck: (metaMs) => {
            whatsappApiMs = metaMs
          },
        }),
        pendingFlowPersist ?? Promise.resolve(),
      ])
    } catch (sendErr) {
      const sanitizedSendErr = sanitizeAlertText(sendErr) || 'Outbound WhatsApp send failed'
      await logAndAlertFailure({
        errorType: 'outbound_send_failed',
        reason: sanitizedSendErr,
        provider: config.provider,
        model: config.model,
      })
      throw new Error(sanitizedSendErr)
    }
    const tOutbound = performance.now() - tOutboundStart
    const totalDispatchMs = Math.round(performance.now() - tStart)
    const e2eFromWebhookMs =
      timingTrace?.webhookArrivalWallMs
        ? Math.max(0, Date.now() - timingTrace.webhookArrivalWallMs)
        : totalDispatchMs

    console.info(
      `[ai latency] total: ${totalDispatchMs}ms (pre_db: ${Math.round(tPreDb)}ms, knowledge: ${Math.round(tKnowledge)}ms, gen: ${Math.round(tGen)}ms, outbound: ${Math.round(tOutbound)}ms) to conversation ${conversationId}`,
    )
    console.info(
      `[whatsapp-ai latency] ${JSON.stringify({
        accountId,
        conversationId,
        configLoadMs: Math.round(configLoadMs),
        preDbMs: Math.round(tPreDb),
        knowledgeMs: Math.round(tKnowledge),
        promptBuildMs: llmTimings?.promptBuildMs ?? 0,
        promptChars: llmTimings?.promptChars ?? 0,
        aiRequestMs: llmTimings?.llmMs ?? 0,
        flowAndAiTotalMs: Math.round(tGen),
        whatsappApiMs,
        outboundTotalMs: Math.round(tOutbound),
        dispatchTotalMs: totalDispatchMs,
        sigMs: timingTrace?.sigMs ?? null,
        tenantMs: timingTrace?.tenantMs ?? null,
        inboundDbMs: timingTrace?.inboundDbMs ?? null,
        flowsAutomationsMs: timingTrace?.flowsAutomationsMs ?? null,
        e2eMs: e2eFromWebhookMs,
      })}`,
    )
  } catch (err) {
    const safeErr = new Error(sanitizeAlertText(err) || 'Auto-reply dispatch failed')
    console.error('[ai auto-reply] dispatch failed:', safeErr)
  } finally {
    if (wamidLockKey) {
      inFlightInboundWamids.delete(wamidLockKey)
    }
  }
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string,
  preloadedCredentials?: MetaCredentials,
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } =
      preloadedCredentials ?? (await loadAccountMetaCredentials(db, accountId))
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    })
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', new Error(sanitizeAlertText(err)))
  }
}
