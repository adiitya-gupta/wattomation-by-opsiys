import { NextResponse, after } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { normalizeSupabaseUrl } from '@/lib/supabase/normalize-url'
import { decrypt } from '@/lib/whatsapp/encryption'
import { getMediaUrl } from '@/lib/whatsapp/meta-api'
import { mirrorInboundMedia } from '@/lib/whatsapp/mirror-inbound-media'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import {
  hasUsableIdentity,
  identityDisplayName,
  resolveInboundIdentity,
  type WaContactPayload,
  type WaIdentity,
} from '@/lib/whatsapp/wa-identity'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import {
  verifyMetaWebhookSignature,
  verifyTokenMatches,
} from '@/lib/whatsapp/webhook-signature'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'
import { resumeAwaitingReply, runAutomationsForTrigger } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply, type AutoReplyTimingTrace } from '@/lib/ai/auto-reply'
import { recordAiReplyLog } from '@/lib/ai/reply-logs'
import { loadAiConfig, resolveConversationMode } from '@/lib/ai/config'
import { aiContextMessageLimit } from '@/lib/ai/defaults'
import { retrieveKnowledge } from '@/lib/ai/knowledge'
import type { LeadQualificationRecord } from '@/lib/ai/flow-manager'
import type { AiConfig, ChatMessage, ConversationMode } from '@/lib/ai/types'
import { checkAccountQuota } from '@/lib/billing/quota'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import type { MetaCredentials, PreloadedContact } from '@/lib/flows/meta-send'
import type { Automation } from '@/types'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import {
  handleTemplateWebhookChange,
  isTemplateWebhookField,
} from '@/lib/whatsapp/template-webhook'

// The `after()` callback in POST runs within this route's max duration.
// Inbound processing can fan out to per-media Meta verification calls, so
// give it headroom beyond the platform default (Vercel clamps this to the
export const dynamic = 'force-dynamic'
export const maxDuration = 60
// Co-locate webhook compute in Singapore (sin1) next to Supabase ap-southeast-1.
export const preferredRegion = 'sin1'

// Lazy-initialized to avoid build-time crash when env vars are missing
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL
    const rawKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY
    const url = normalizeSupabaseUrl(rawUrl)
    const key = rawKey?.trim().replace(/^["']|["']$/g, '').trim()

    if (!url || !key) {
      const missing = [
        !url ? 'NEXT_PUBLIC_SUPABASE_URL/SUPABASE_URL' : null,
        !key ? 'SUPABASE_SERVICE_ROLE_KEY/SUPABASE_SERVICE_KEY' : null,
      ]
        .filter(Boolean)
        .join(', ')
      throw new Error(`WhatsApp webhook admin client misconfigured: missing ${missing}`)
    }

    _adminClient = createClient(
      url,
      key,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    )
  }
  return _adminClient
}

export function __resetWebhookAdminClientForTests() {
  _adminClient = null
}

interface WhatsAppMessage {
  id: string
  /**
   * Sender's phone number. **Optional since Meta's username rollout** —
   * a sender who has adopted a WhatsApp username and has no recent
   * interaction history with this business arrives with no phone number
   * at all, identified only by `from_user_id` (issue #519). See
   * `@/lib/whatsapp/wa-identity`.
   */
  from?: string
  /** Sender's business-scoped user ID (BSUID). */
  from_user_id?: string
  /** Sender's portfolio-level BSUID. */
  from_parent_user_id?: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: { id: string; mime_type: string; caption?: string }
  video?: { id: string; mime_type: string; caption?: string }
  document?: { id: string; mime_type: string; filename?: string; caption?: string }
  audio?: { id: string; mime_type: string }
  sticker?: { id: string; mime_type: string }
  location?: { latitude: number; longitude: number; name?: string; address?: string }
  reaction?: { message_id: string; emoji: string }
  /**
   * Set when the customer taps a button or list row on an interactive
   * message we sent. `button_reply.id` / `list_reply.id` is whatever id
   * we put on the button/row when sending — the Flows engine uses this
   * to advance the per-contact run.
   */
  interactive?: {
    type: 'button_reply' | 'list_reply'
    button_reply?: { id: string; title: string }
    list_reply?: { id: string; title: string; description?: string }
  }
  /**
   * Set when the customer taps a QUICK_REPLY button on a *template*
   * message — a broadcast, or any template send. Meta uses a different
   * envelope from `interactive` above: `type: 'button'`, the label in
   * `button.text`, and the payload configured on the template's button
   * in `button.payload` (Meta's own template editor doesn't ask for a
   * payload and mirrors the label into it).
   */
  button?: { text?: string; payload?: string }
  /** Present when the customer swipe-replies to one of our messages. */
  context?: { id: string }
}

/** One entry of a failed status's `errors` array, as Meta sends it. */
interface MetaStatusError {
  code: number
  title: string
  message?: string
  error_data?: { details?: string }
  href?: string
}

interface WhatsAppWebhookEntry {
  id: string
  changes: Array<{
    value: {
      messaging_product: string
      metadata: {
        display_phone_number: string
        phone_number_id: string
      }
      contacts?: Array<{
        profile: { name?: string; username?: string }
        /** Absent for a username-only sender — see WhatsAppMessage.from. */
        wa_id?: string
        user_id?: string
        parent_user_id?: string
      }>
      messages?: WhatsAppMessage[]
      statuses?: Array<{
        id: string
        status: string
        timestamp: string
        recipient_id: string
        /**
         * Only present when `status === 'failed'`. Meta's reason for the
         * failure — `code` is a stable numeric error code (e.g. 131049),
         * `title` a short label, `error_data.details` the human-readable
         * explanation. See #535.
         */
        errors?: MetaStatusError[]
      }>
    }
    field: string
  }>
}

// GET - Webhook verification
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const mode = searchParams.get('hub.mode') || searchParams.get('hub_mode')
    const challenge = searchParams.get('hub.challenge') || searchParams.get('hub_challenge')
    const rawVerifyToken = searchParams.get('hub.verify_token') || searchParams.get('hub_verify_token')
    const verifyToken = rawVerifyToken?.trim().replace(/^["']|["']$/g, '').trim()

    if (!mode || !challenge || !verifyToken) {
      return NextResponse.json(
        { error: 'Missing verification parameters' },
        { status: 400 }
      )
    }

    if (mode !== 'subscribe') {
      return NextResponse.json(
        { error: 'Invalid verification mode' },
        { status: 400 }
      )
    }

    // Platform-level verification:
    // Read platform verify token(s) from WHATSAPP_VERIFY_TOKEN (with META_VERIFY_TOKEN compatibility fallback)
    const platformSecrets = [
      process.env.WHATSAPP_VERIFY_TOKEN,
      process.env.META_VERIFY_TOKEN,
      process.env.META_WEBHOOK_VERIFY_TOKEN,
      process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
    ].filter(Boolean) as string[]

    const candidateTokens: string[] = []
    for (const raw of platformSecrets) {
      for (const token of raw.split(',')) {
        const clean = token.trim().replace(/^["']|["']$/g, '').trim()
        if (clean) candidateTokens.push(clean)
      }
    }

    if (candidateTokens.length === 0) {
      console.error(
        '[webhook] Webhook verification failed: no platform verify token configured (set WHATSAPP_VERIFY_TOKEN or META_VERIFY_TOKEN).'
      )
      return NextResponse.json(
        { error: 'Platform webhook verify token is not configured' },
        { status: 500 }
      )
    }

    let tokenMatched = false
    for (const candidate of candidateTokens) {
      if (verifyTokenMatches(candidate, verifyToken)) {
        tokenMatched = true
        break
      }
    }

    if (tokenMatched) {
      // Return challenge as plain text with 200 OK
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      })
    }

    console.warn(
      '[webhook] Verification token mismatch: incoming token did not match platform verify token.'
    )
    return NextResponse.json(
      { error: 'Verification token mismatch' },
      { status: 403 }
    )
  } catch (error) {
    console.error('Error in webhook GET verification:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

interface WebhookTimingSeed {
  webhookArrivalWallMs: number
  webhookPerfStartMs: number
  sigMs: number
}

// POST - Receive messages
export async function POST(request: Request) {
  const webhookArrivalWallMs = Date.now()
  const webhookPerfStartMs = performance.now()
  // Read raw body first so we can HMAC-verify the exact bytes Meta
  // signed. request.json() would re-encode and break the signature.
  const rawBody = await readCappedBody(request)
  if (rawBody === null) {
    console.warn('[webhook] rejected oversized payload')
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
  }
  const signature = request.headers.get('x-hub-signature-256')

  if (!verifyMetaWebhookSignature(rawBody, signature)) {
    // 401 (not 200) — we want Meta's delivery dashboard to show failures
    // loudly if a misconfiguration causes signatures to stop matching,
    // rather than silently eating events.
    console.warn('[webhook] rejected request with invalid signature')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }
  const sigMs = Math.round(performance.now() - webhookPerfStartMs)

  let body: { entry?: WhatsAppWebhookEntry[] }
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  after(async () => {
    try {
      await processWebhook(body, {
        webhookArrivalWallMs,
        webhookPerfStartMs,
        sigMs,
      })
    } catch (error) {
      console.error('Error processing webhook:', error)
    }
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

async function processWebhook(
  body: { entry?: WhatsAppWebhookEntry[] },
  timingSeed?: WebhookTimingSeed,
) {
  if (!body.entry) return

  for (const entry of body.entry) {
    for (const change of entry.changes) {
      // Template-lifecycle events (status / quality / components
      // updates from Meta) come in on a different change.field and
      // have a different value shape — route them through the
      // dedicated handler. Skip the messaging branches below so we
      // don't try to read message-shaped fields off a template event.
      // `entry.id` is the WABA id for template events — the handler
      // needs it to resolve the owning account when the template has
      // no local row yet (#534).
      if (isTemplateWebhookField(change.field)) {
        await handleTemplateWebhookChange(
          {
            field: change.field,
            value: change.value as unknown,
            wabaId: entry.id,
          },
          supabaseAdmin(),
        )
        continue
      }

      const value = change.value

      const phoneNumberId = value.metadata?.phone_number_id
      interface WhatsAppConfigRow {
        id: string
        account_id: string
        user_id: string
        phone_number_id: string
        access_token: string
        mirror_inbound_media?: boolean
      }
      let resolvedAccountId: string | null = null
      let resolvedConfig: WhatsAppConfigRow | null = null

      const tenantStart = performance.now()
      if (phoneNumberId) {
        const { data: configRows, error: configError } = await supabaseAdmin()
          .from('whatsapp_config')
          .select('id, account_id, user_id, phone_number_id, access_token, mirror_inbound_media')
          .eq('phone_number_id', phoneNumberId)

        if (configError) {
          console.error(
            'Error fetching whatsapp_config for phone_number_id:',
            phoneNumberId,
            configError
          )
        } else if (!configRows || configRows.length === 0) {
          console.warn('[webhook] Unknown phone_number_id; no matching configuration:', phoneNumberId)
        } else if (configRows.length > 1) {
          console.error(
            `[webhook] Multiple configs (${configRows.length}) found for phone_number_id: ${phoneNumberId} — event dropped to preserve cross-tenant isolation.`
          )
        } else {
          resolvedConfig = configRows[0] as WhatsAppConfigRow
          resolvedAccountId = configRows[0].account_id
        }
      }
      const tenantMs = Math.round(performance.now() - tenantStart)

      // Handle status updates strictly isolated to the owning account
      if (value.statuses) {
        if (!resolvedAccountId) {
          console.warn(
            '[webhook] Dropping status update because phone_number_id could not be resolved to a single tenant account:',
            phoneNumberId
          )
        } else {
          for (const status of value.statuses) {
            await handleStatusUpdate(status, resolvedAccountId)
          }
        }
      }

      // Handle incoming messages
      if (!value.messages || !value.contacts) continue
      if (!resolvedConfig || !resolvedAccountId) {
        console.warn('[webhook] Dropping incoming message: phone_number_id could not be resolved to an active config:', phoneNumberId)
        continue
      }

      const config = resolvedConfig
      let decryptedAccessToken: string
      try {
        decryptedAccessToken = decrypt(config.access_token as string)
      } catch (err) {
        console.error(
          `[webhook] Decryption failed for credential 'whatsapp_config.access_token' (account: ${resolvedAccountId}, phone_number_id: ${phoneNumberId}): check that ENCRYPTION_KEY matches the key used when saving WhatsApp settings:`,
          err instanceof Error ? err.message : err,
        )
        continue
      }

      const preloadedCredentials: MetaCredentials = {
        phoneNumberId: config.phone_number_id,
        accessToken: decryptedAccessToken,
      }

      for (let i = 0; i < value.messages.length; i++) {
        const message = value.messages[i]
        const contact = value.contacts[i] || value.contacts[0]
        const timingTrace: AutoReplyTimingTrace = {
          webhookArrivalWallMs: timingSeed?.webhookArrivalWallMs,
          webhookPerfStartMs: timingSeed?.webhookPerfStartMs,
          sigMs: timingSeed?.sigMs,
          tenantMs,
        }

        await processMessage(
          message,
          contact,
          // Tenancy — drives every contact / conversation lookup
          // and the engines' active-row dispatch.
          config.account_id,
          // Audit / sender-of-record — used as the user_id on row
          // inserts that need it for NOT NULL FK compliance. Always
          // the admin who saved the WhatsApp config.
          config.user_id,
          decryptedAccessToken,
          // Default ON: the column is NOT NULL DEFAULT TRUE, but a row
          // read before migration 039 lands would have it undefined,
          // and losing attachments is the failure mode worth avoiding.
          config.mirror_inbound_media !== false,
          preloadedCredentials,
          timingTrace,
        )
      }
    }
  }
}

// The happy-path status ladder — pending → sent → delivered → read →
// replied. Webhook replays must never regress a recipient back down
// this ladder.
//
// `failed` is NOT on this ladder. It's a terminal side branch that is
// only valid from the early states (pending / sent) — once Meta has
// delivered or the user has read or replied, a later "failed" status
// event is a bug in Meta's pipeline or a spoof attempt and must be
// ignored.
const RECIPIENT_STATUS_LADDER = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
] as const

function ladderLevel(s: string): number {
  const idx = (RECIPIENT_STATUS_LADDER as readonly string[]).indexOf(s)
  return idx < 0 ? -1 : idx
}

/**
 * Can a recipient transition from `current` to `incoming`?
 *   - Along the ladder, only forward moves are allowed.
 *   - `failed` is accepted only from `pending` or `sent`; it's refused
 *     once the recipient has reached any of the success states.
 */
function isValidStatusTransition(current: string, incoming: string): boolean {
  if (incoming === 'failed') {
    return current === 'pending' || current === 'queued' || current === 'sent'
  }
  if (current === 'failed') {
    return false // failed is terminal
  }
  if (current === 'queued' && incoming !== 'queued') {
    return ladderLevel(incoming) >= 0
  }
  const ci = ladderLevel(current)
  const ii = ladderLevel(incoming)
  if (ii < 0) return false // unknown incoming status
  if (ci < 0) return true // unknown current — accept anything on the ladder
  return ii > ci
}

async function handleStatusUpdate(
  status: {
    id: string
    status: string
    timestamp: string
    recipient_id: string
    errors?: MetaStatusError[]
  },
  accountId: string
) {
  // Meta's reason for a failed send (#535). Only read on `failed`; a
  // later non-failed status for the same wamid leaves the error
  // columns alone rather than clearing them, so the reason survives.
  const failure =
    status.status === 'failed' && status.errors?.[0]
      ? {
          code: status.errors[0].code,
          title: status.errors[0].title,
          details: status.errors[0].error_data?.details ?? null,
        }
      : null

  if (failure) {
    console.warn(
      `WhatsApp message ${status.id} failed: [${failure.code}] ${failure.title}` +
        (failure.details ? ` — ${failure.details}` : '')
    )
  }

  // 1) Mirror onto messages (tenant-isolated via parent conversation)
  const messageUpdate: Record<string, unknown> = { status: status.status }
  if (failure) {
    messageUpdate.error_code = failure.code
    messageUpdate.error_title = failure.title
    messageUpdate.error_details = failure.details
  }
  const { data: targetMessage } = await supabaseAdmin()
    .from('messages')
    .select('id, conversation_id, conversations!inner(account_id)')
    .eq('message_id', status.id)
    .eq('conversations.account_id', accountId)
    .limit(1)
    .maybeSingle()

  if (targetMessage) {
    const { error: msgErr } = await supabaseAdmin()
      .from('messages')
      .update(messageUpdate)
      .eq('id', targetMessage.id)

    if (msgErr) {
      console.error('Error updating message status:', msgErr)
    }
  }

  // 2) Mirror onto broadcast_recipients via whatsapp_message_id (tenant-isolated via parent broadcast)
  const tsIso = new Date(parseInt(status.timestamp) * 1000).toISOString()

  const { data: recipient, error: recFetchErr } = await supabaseAdmin()
    .from('broadcast_recipients')
    .select('id, status, broadcasts!inner(account_id)')
    .eq('whatsapp_message_id', status.id)
    .eq('broadcasts.account_id', accountId)
    .maybeSingle()

  if (recFetchErr) {
    console.error('Error fetching broadcast recipient:', recFetchErr)
  } else if (
    recipient &&
    // Guard transitions — forward-only on the success ladder, and
    // `failed` only from pre-delivered states.
    isValidStatusTransition(recipient.status, status.status)
  ) {
    const update: Record<string, unknown> = { status: status.status }
    if (status.status === 'sent' && !('sent_at' in update)) update.sent_at = tsIso
    if (status.status === 'delivered') update.delivered_at = tsIso
    if (status.status === 'read') update.read_at = tsIso
    if (failure) {
      update.error_code = failure.code ?? null
      update.error_message =
        `[${failure.code}] ${failure.title}` +
        (failure.details ? `: ${failure.details}` : '')
    }

    const { error: recUpdateErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update(update)
      .eq('id', recipient.id)

    if (recUpdateErr) {
      console.error('Error updating broadcast recipient status:', recUpdateErr)
    }
  }

  // 3) Webhook fan-out for messages we store (inbox / API sends), scoped to accountId.
  if (targetMessage) {
    await dispatchWebhookEvent(
      supabaseAdmin(),
      accountId,
      'message.status_updated',
      {
        whatsapp_message_id: status.id,
        conversation_id: targetMessage.conversation_id,
        status: status.status,
      }
    )
  }
}

/**
 * If an inbound message's sender is on a still-unreplied
 * broadcast_recipients row, flip it to `replied` so the reply count
 * advances on the parent broadcast.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
async function flagBroadcastReplyIfAny(accountId: string, contactId: string) {
  try {
    // Most recent outbound broadcast in this account that hasn't
    // been replied to yet. Account-scoped so a shared inbox reply
    // marks the broadcast as replied regardless of which teammate
    // sent it.
    const { data: recs, error } = await supabaseAdmin()
      .from('broadcast_recipients')
      .select('id, status, broadcast_id, broadcasts!inner(account_id)')
      .eq('contact_id', contactId)
      .eq('broadcasts.account_id', accountId)
      .in('status', ['sent', 'delivered', 'read'])
      .order('created_at', { ascending: false })
      .limit(1)

    if (error || !recs || recs.length === 0) return

    const row = recs[0]
    const { error: updErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update({ status: 'replied', replied_at: new Date().toISOString() })
      .eq('id', row.id)

    if (updErr) {
      console.error('Error marking broadcast recipient replied:', updErr)
    }
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err)
  }
}

/**
 * Resolve a Meta-side message_id into the matching internal UUID, scoped
 * to one conversation. Returns null when we never received the parent
 * (e.g. a swipe-reply to a message older than this CRM install).
 */
async function lookupInternalIdByMetaId(
  metaId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', metaId)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[webhook] lookupInternalIdByMetaId failed:', error.message)
    return null
  }
  return data?.id ?? null
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 *
 * Best-effort: a missing parent (we never received it) is logged and
 * skipped so the webhook still acks 200 to Meta.
 */
async function handleReaction(
  message: WhatsAppMessage,
  conversationId: string,
  contactId: string
) {
  const reaction = message.reaction
  if (!reaction?.message_id) return

  const targetInternalId = await lookupInternalIdByMetaId(
    reaction.message_id,
    conversationId
  )
  if (!targetInternalId) {
    console.warn(
      '[webhook] reaction target message not found; skipping',
      reaction.message_id
    )
    return
  }

  // Empty emoji = removal (per Meta's Cloud API spec).
  if (!reaction.emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetInternalId)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId)
    if (delError) {
      console.error('[webhook] reaction delete failed:', delError.message)
    }
    return
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji: reaction.emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    )
  if (upsertError) {
    console.error('[webhook] reaction upsert failed:', upsertError.message)
  }
}

async function safePrefetch<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn()
  } catch {
    return null
  }
}

function hasMethod(obj: unknown, method: string): boolean {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    typeof (obj as Record<string, unknown>)[method] === 'function'
  )
}

async function processMessage(
  message: WhatsAppMessage,
  contact: WaContactPayload | undefined,
  // Tenancy. Resolved from the matched whatsapp_config row; every
  // contact / conversation / message row created downstream is
  // stamped with this so any member of the account can see it.
  accountId: string,
  // Sender-of-record for inserts that need a NOT NULL user_id FK
  // (contacts, conversations). Always the admin who saved the
  // WhatsApp config; the choice is arbitrary post-017 but stable.
  configOwnerUserId: string,
  accessToken: string,
  // Per-account opt-out for the inbound-media mirror (migration 039).
  // See parseMessageContent for what it turns off.
  mirrorMedia: boolean,
  preloadedCredentials?: MetaCredentials,
  timingTrace?: AutoReplyTimingTrace,
) {
  const tMsgStart = performance.now()
  const deferredTasks: Promise<unknown>[] = []

  // Phone number OR business-scoped user ID — Meta sends only the
  // latter for a sender who has adopted a WhatsApp username (#519).
  const identity = resolveInboundIdentity(message, contact)
  if (!hasUsableIdentity(identity)) {
    // Neither key present. Creating a row anyway would mean an
    // unreachable contact that can never be matched again, so drop the
    // delivery loudly instead of silently accumulating them.
    console.error(
      '[webhook] inbound message carries neither a phone number nor a BSUID; skipping:',
      message.id
    )
    return
  }

  // Run contact resolution and AI config lookup (+ key decryption) in parallel
  const [contactOutcome, loadedAiConfig] = await Promise.all([
    findOrCreateContact(accountId, configOwnerUserId, identity, deferredTasks),
    loadAiConfig(supabaseAdmin(), accountId, {
      requireActive: false,
      requireDecryptedKey: true,
    }).catch((err) => {
      console.warn('[webhook] failed to load AI config for mode resolution:', err)
      return null
    }),
  ])
  if (!contactOutcome) return
  const contactRecord = contactOutcome.contact
  const aiConfig: AiConfig | null = loadedAiConfig
  const isAiActive = !!(aiConfig?.isActive && aiConfig?.autoReplyEnabled)
  const conversationMode: ConversationMode = resolveConversationMode(aiConfig)

  // Find or create conversation
  const convResult = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contactRecord.id
  )
  if (!convResult) {
    if (deferredTasks.length > 0) await Promise.allSettled(deferredTasks)
    return
  }
  const conversation = convResult.conversation

  // Emit conversation.created ordered before message.received without blocking
  // the critical path (awaited inside deferredTasks at end of after()).
  let conversationCreatedPromise: Promise<void> | null = null
  if (convResult.created) {
    conversationCreatedPromise = dispatchWebhookEvent(
      supabaseAdmin(),
      accountId,
      'conversation.created',
      {
        conversation_id: conversation.id,
        contact_id: contactRecord.id,
      },
    ).catch((err) => {
      console.warn('[webhook] conversation.created dispatch error:', err)
    })
    deferredTasks.push(conversationCreatedPromise)
  }

  // Reactions short-circuit here — they aren't messages.
  if (message.type === 'reaction') {
    await handleReaction(message, conversation.id, contactRecord.id)
    if (deferredTasks.length > 0) await Promise.allSettled(deferredTasks)
    return
  }

  // Parse message content, optional swipe-reply lookup, and first-inbound check in parallel.
  // A freshly created conversation always has 0 prior customer messages (skip COUNT query).
  const [parsedContent, replyToInternalId, priorCustomerMsgCount] = await Promise.all([
    parseMessageContent(
      message,
      accessToken,
      mirrorMedia ? { accountId } : null
    ),
    message.context?.id
      ? lookupInternalIdByMetaId(message.context.id, conversation.id)
      : Promise.resolve(null),
    convResult.created
      ? Promise.resolve(0)
      : supabaseAdmin()
          .from('messages')
          .select('id', { count: 'exact', head: true })
          .eq('conversation_id', conversation.id)
          .eq('sender_type', 'customer')
          .then((r: { count: number | null }) => r?.count ?? 0),
  ])

  const { contentText, mediaUrl, mediaType, interactiveReplyId } = parsedContent
  if (message.context?.id && !replyToInternalId) {
    console.warn('[webhook] reply context parent not found:', message.context.id)
  }
  const isFirstInboundMessage = (priorCustomerMsgCount ?? 0) === 0

  const ALLOWED_CONTENT_TYPES = new Set([
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive',
  ])
  const contentType = ALLOWED_CONTENT_TYPES.has(message.type)
    ? message.type
    : message.type === 'sticker'
      ? 'image'         // stickers are images
      : message.type === 'button'
        ? 'interactive' // template quick-reply tap (issue #478)
        : 'text'        // reaction, unknown → text fallback

  // Idempotent insert boundary (migration 037 unique index).
  const { data: insertedRows, error: msgError } = await supabaseAdmin()
    .from('messages')
    .upsert(
      {
        conversation_id: conversation.id,
        sender_type: 'customer',
        content_type: contentType,
        content_text: contentText,
        media_url: mediaUrl,
        media_type: mediaType,
        message_id: message.id,
        status: 'delivered',
        created_at: new Date(parseInt(message.timestamp) * 1000).toISOString(),
        reply_to_message_id: replyToInternalId,
        interactive_reply_id: interactiveReplyId,
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }
    )
    .select('id')

  if (msgError) {
    console.error('Error inserting message:', msgError)
    if (deferredTasks.length > 0) await Promise.allSettled(deferredTasks)
    return
  }

  // Replayed delivery: exit cleanly before any side effects.
  if (!insertedRows || insertedRows.length === 0) {
    console.info(
      '[webhook] duplicate inbound message ignored (idempotent replay):',
      message.id
    )
    if (deferredTasks.length > 0) await Promise.allSettled(deferredTasks)
    return
  }

  if (timingTrace) {
    timingTrace.inboundDbMs = Math.round(performance.now() - tMsgStart)
  }

  // Broadcast attribution runs asynchronously inside after()
  deferredTasks.push(flagBroadcastReplyIfAny(accountId, contactRecord.id))

  const inboundText = contentText ?? message.text?.body ?? ''
  const shouldPrefetchAi = isAiActive && !interactiveReplyId && inboundText.trim().length > 0
  const db = supabaseAdmin()

  const tFlowAutoStart = performance.now()

  // Parallelize conversation unread bump, reopen check, flow dispatch, and safe AI prefetches
  const msgLimit = aiContextMessageLimit()
  const [
    bumpRes,
    ,
    flowResult,
    prefetchedAutomations,
    prefetchedUnifiedMsgs,
    prefetchedQualification,
    prefetchedQuota,
    prefetchedRateLimitOk,
    prefetchedKnowledge,
  ] = await Promise.all([
    db.rpc('bump_conversation_on_inbound', {
      p_conversation_id: conversation.id,
      p_last_message_text: contentText || `[${message.type}]`,
    }),
    reopenClosedConversation(db, conversation),
    dispatchInboundToFlows({
      accountId,
      userId: configOwnerUserId,
      contactId: contactRecord.id,
      conversationId: conversation.id,
      message: interactiveReplyId
        ? {
            kind: 'interactive_reply',
            reply_id: interactiveReplyId,
            reply_title: contentText ?? '',
            meta_message_id: message.id,
          }
        : {
            kind: 'text',
            text: inboundText,
            meta_message_id: message.id,
          },
      isFirstInboundMessage,
      conversationMode,
    }),
    safePrefetch(async () => {
      const { data, error } = await db
        .from('automations')
        .select('*')
        .eq('account_id', accountId)
        .eq('is_active', true)
      if (error || !Array.isArray(data)) return null
      return data as Automation[]
    }),
    shouldPrefetchAi
      ? safePrefetch(async () => {
          let msgQ = db
            .from('messages')
            .select('id, sender_type, content_type, content_text, status, replied_to_wamid, created_at')
            .eq('conversation_id', conversation.id)
          if (!hasMethod(msgQ, 'order')) return null
          if (hasMethod(msgQ, 'neq')) {
            msgQ = msgQ.neq('status', 'failed')
          }
          const { data, error } = await msgQ
            .order('created_at', { ascending: false })
            .limit(Math.max(msgLimit + 10, 20))
          if (error || !Array.isArray(data) || data.length === 0) return null
          const rows = (data as Array<{
            id: string
            sender_type: 'customer' | 'agent' | 'bot'
            content_type?: string | null
            content_text: string | null
            status?: string | null
            replied_to_wamid?: string | null
            created_at: string
          }>).filter((r) => r.status !== 'failed')
          const botMessages = rows
            .filter((r) => r.sender_type === 'bot')
            .slice(0, 10)
            .map((r) => ({
              id: r.id,
              content_text: r.content_text,
              created_at: r.created_at,
              status: r.status ?? null,
              replied_to_wamid: r.replied_to_wamid ?? null,
            }))
          const chatMessages: ChatMessage[] = rows
            .filter(
              (r) =>
                (!r.content_type || r.content_type === 'text') &&
                r.content_text &&
                r.content_text.trim(),
            )
            .slice(0, msgLimit)
            .reverse()
            .map((r) => ({
              role: r.sender_type === 'customer' ? 'user' : 'assistant',
              content: r.content_text!.trim(),
            }))
          return { botMessages, chatMessages }
        })
      : Promise.resolve(null),
    shouldPrefetchAi
      ? safePrefetch(async () => {
          const q = db
            .from('ai_lead_qualifications')
            .select('*')
            .eq('conversation_id', conversation.id)
          if (!hasMethod(q, 'maybeSingle')) return null
          const { data, error } = await q.maybeSingle()
          return !error && data ? (data as LeadQualificationRecord) : null
        })
      : Promise.resolve(null),
    shouldPrefetchAi
      ? safePrefetch(async () => {
          const subProbe = db.from('subscriptions').select('plan_id').eq('account_id', accountId)
          if (!hasMethod(subProbe, 'maybeSingle')) return null
          return checkAccountQuota(db, accountId, 'ai_tokens')
        })
      : Promise.resolve(null),
    shouldPrefetchAi
      ? safePrefetch(async () => {
          const r = await checkRateLimit(
            `ai-autoreply:${accountId}`,
            RATE_LIMITS.aiAutoReplyAccount,
          )
          return r.success
        })
      : Promise.resolve(null),
    shouldPrefetchAi && aiConfig
      ? safePrefetch(async () => {
          const kProbe = db.from('ai_knowledge_chunks').select('id').eq('account_id', accountId)
          if (!hasMethod(kProbe, 'limit')) return null
          return retrieveKnowledge(db, accountId, aiConfig, inboundText)
        })
      : Promise.resolve(null),
  ])

  if (bumpRes?.error) {
    console.error('Error updating conversation:', bumpRes.error)
  }

  const flowConsumed = flowResult.consumed

  const preloadedContact: PreloadedContact = {
    id: contactRecord.id,
    name: contactRecord.name ?? null,
    phone: contactRecord.phone ?? null,
    wa_user_id: contactRecord.wa_user_id ?? null,
  }
  const preloadedConversation =
    conversation && 'ai_reply_count' in conversation
      ? {
          assigned_agent_id: (conversation.assigned_agent_id as string | null) ?? null,
          ai_autoreply_disabled: Boolean(conversation.ai_autoreply_disabled),
          ai_reply_count: (conversation.ai_reply_count as number | null) ?? 0,
        }
      : undefined
  const preloadedMessages = prefetchedUnifiedMsgs?.chatMessages ?? undefined
  const preloadedBotMessages = prefetchedUnifiedMsgs?.botMessages ?? undefined

  const sharedPreload = {
    skipOwnershipChecks: true,
    conversationVerified: true,
    inboundMessageId: message.id,
    preloadedAutomations: prefetchedAutomations ?? undefined,
    preloadedAiConfig: aiConfig,
    preloadedCredentials,
    preloadedContact,
    preloadedConversation,
    preloadedMessages,
    preloadedBotMessages,
    preloadedQualification: prefetchedQualification ?? undefined,
    preloadedKnowledge: prefetchedKnowledge ?? undefined,
    preloadedQuota: prefetchedQuota ?? undefined,
    preloadedRateLimitOk: prefetchedRateLimitOk ?? undefined,
    deferredTasks,
    timingTrace,
  }

  const automationConsumed = flowConsumed
    ? false
    : await resumeAwaitingReply({
        accountId,
        contactId: contactRecord.id,
        context: {
          message_text: inboundText,
          conversation_id: conversation.id,
          interactive_reply_id: interactiveReplyId ?? undefined,
        },
        preload: sharedPreload,
      })
  const contentConsumed = flowConsumed || automationConsumed

  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
  )[] = []
  if (!contentConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match')
    if (interactiveReplyId) {
      automationTriggers.push('interactive_reply')
    }
  }
  if (contactOutcome.wasCreated) automationTriggers.unshift('new_contact_created')
  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')

  const isHandedOverToAi =
    typeof conversation?.ai_handoff_summary === 'string' &&
    conversation.ai_handoff_summary.includes('Handed over to AI Agent')

  const suppressConversationalReplies =
    (conversationMode === 'ai_agent' && isAiActive) ||
    (conversationMode === 'flow_first' && flowConsumed) ||
    (isHandedOverToAi && isAiActive)

  let automationReplied = false
  for (const triggerType of automationTriggers) {
    // Skip empty triggers immediately when automations were cleanly preloaded
    if (
      prefetchedAutomations &&
      prefetchedAutomations.length > 0 &&
      !prefetchedAutomations.some((a) => a.trigger_type === triggerType)
    ) {
      continue
    }
    const dispatchOutcome = await runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
        interactive_reply_id: interactiveReplyId ?? undefined,
      },
      suppressConversationalReplies,
      ...sharedPreload,
    }).catch((err) => {
      console.error('[automations] dispatch failed:', err)
      return undefined
    })
    if (dispatchOutcome && dispatchOutcome.repliedCount > 0) {
      automationReplied = true
    }
  }

  if (timingTrace) {
    timingTrace.flowsAutomationsMs = Math.round(performance.now() - tFlowAutoStart)
  }

  // AI auto-reply.
  if (!contentConsumed && !automationReplied && !interactiveReplyId && inboundText.trim()) {
    console.info(`[webhook] dispatching inbound message ${message.id} to AI auto-reply (account: ${accountId}, conversation: ${conversation.id})`)
    await dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
      inboundMessageId: message.id,
      automationReplied: false,
      conversationMode,
      preloadedConfig: aiConfig,
      preloadedContact,
      preloadedConversation,
      preloadedCredentials,
      preloadedMessages,
      preloadedBotMessages,
      preloadedQualification: prefetchedQualification ?? undefined,
      preloadedKnowledge: prefetchedKnowledge ?? undefined,
      preloadedQuota: prefetchedQuota ?? undefined,
      preloadedRateLimitOk: prefetchedRateLimitOk ?? undefined,
      preloadedAutomations: prefetchedAutomations ?? undefined,
      deferredTasks,
      timingTrace,
    })
  } else if (automationReplied) {
    console.info(`[webhook] skipping AI auto-reply: message ${message.id} was already answered by an automation`)
    deferredTasks.push(
      recordAiReplyLog(db, {
        accountId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
        inboundWamid: message.id,
        outcome: 'skipped',
        errorType: 'webhook_automation_replied',
        reason: 'Inbound message was already answered by an automation',
      }),
    )
  } else if (!inboundText.trim()) {
    console.info(`[webhook] skipping AI auto-reply: message ${message.id} has no text content`)
    deferredTasks.push(
      recordAiReplyLog(db, {
        accountId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
        inboundWamid: message.id,
        outcome: 'skipped',
        errorType: 'webhook_non_text',
        reason: `Inbound message type ${message.type} has no text content`,
      }),
    )
  } else if (interactiveReplyId) {
    console.info(`[webhook] skipping AI auto-reply: message ${message.id} is an interactive reply (${interactiveReplyId})`)
    deferredTasks.push(
      recordAiReplyLog(db, {
        accountId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
        inboundWamid: message.id,
        outcome: 'skipped',
        errorType: 'webhook_interactive_reply',
        reason: `Interactive reply (${interactiveReplyId}) bypassed plain-text AI`,
      }),
    )
  } else if (contentConsumed) {
    console.info(`[webhook] skipping AI auto-reply: message ${message.id} was consumed by ${flowConsumed ? 'flow' : 'automation'}`)
    deferredTasks.push(
      recordAiReplyLog(db, {
        accountId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
        inboundWamid: message.id,
        outcome: 'skipped',
        errorType: flowConsumed ? 'webhook_flow_consumed' : 'webhook_automation_consumed',
        reason: `Inbound message consumed by ${flowConsumed ? 'flow' : 'automation'}`,
      }),
    )
  }

  // message.received webhook (public API) ordered after conversation.created when newly opened.
  deferredTasks.push(
    (async () => {
      if (conversationCreatedPromise) {
        await conversationCreatedPromise
      }
      await dispatchWebhookEvent(supabaseAdmin(), accountId, 'message.received', {
        conversation_id: conversation.id,
        contact_id: contactRecord.id,
        whatsapp_message_id: message.id,
        content_type: contentType,
        text: contentText,
      })
    })().catch((err) => {
      console.warn('[webhook] message.received dispatch error:', err)
    }),
  )

  if (deferredTasks.length > 0) {
    await Promise.allSettled(deferredTasks)
  }
}

async function parseMessageContent(
  message: WhatsAppMessage,
  accessToken: string,
  // Tenancy + opt-out for the media mirror. Null disables mirroring
  // entirely, which is what the account-level toggle does.
  mirror: { accountId: string } | null
): Promise<{
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null
}> {
  // getMediaUrl signature is (mediaId, accessToken) — earlier code had
  // the args swapped, so every verification hit an invalid Meta URL and
  // fell through to the catch block, leaving mediaUrl as null. That's
  // why images showed up as empty bubbles in the inbox.
  //
  // Beyond verifying, this is where inbound media gets COPIED into the
  // `chat-media` bucket (issue #466). Meta deletes media ~30 days after
  // receipt, so the `/api/whatsapp/media/<id>` proxy URL we used to
  // store is a pointer with an expiry date on it — every inbound
  // attachment silently became "Photo unavailable" a month later.
  // Mirroring stores a durable public URL instead.
  //
  // The mirror is strictly best-effort. `mirrorInboundMedia` swallows
  // its own failures and returns null, and we fall back to the proxy
  // URL — a webhook that throws would have Meta retry the delivery and
  // re-run everything downstream, which is a far worse outcome than an
  // attachment that expires.
  const verifyAndBuildUrl = async (
    mediaId: string,
    fileName?: string | null
  ): Promise<string | null> => {
    try {
      const info = await getMediaUrl({ mediaId, accessToken })

      if (mirror) {
        const mirrored = await mirrorInboundMedia({
          storage: supabaseAdmin().storage,
          accountId: mirror.accountId,
          mediaId,
          downloadUrl: info.url,
          accessToken,
          mimeType: info.mimeType,
          fileSize: info.fileSize,
          fileName,
          messageTimestamp: message.timestamp,
        })
        if (mirrored) return mirrored
      }

      return `/api/whatsapp/media/${mediaId}`
    } catch (error) {
      console.error(
        `Failed to verify media ${mediaId} with Meta:`,
        error instanceof Error ? error.message : error
      )
      return null
    }
  }

  // Default shape — each case overrides only the fields it cares about.
  // Keeps the new `interactiveReplyId` field DRY across every return site.
  const empty = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
  }

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text?.body || null }

    case 'image':
      if (message.image?.id) {
        return {
          ...empty,
          contentText: message.image.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.image.id),
          mediaType: message.image.mime_type,
        }
      }
      return empty

    case 'video':
      if (message.video?.id) {
        return {
          ...empty,
          contentText: message.video.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.video.id),
          mediaType: message.video.mime_type,
        }
      }
      return empty

    case 'document':
      if (message.document?.id) {
        return {
          ...empty,
          contentText:
            message.document.caption || message.document.filename || null,
          // The sender's own filename becomes the mirrored object's
          // name, so saving the attachment yields `invoice.pdf` even
          // when a caption displaced the filename in content_text.
          mediaUrl: await verifyAndBuildUrl(
            message.document.id,
            message.document.filename
          ),
          mediaType: message.document.mime_type,
        }
      }
      return empty

    case 'audio':
      if (message.audio?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.audio.id),
          mediaType: message.audio.mime_type,
        }
      }
      return empty

    case 'sticker':
      // Stickers are images under the hood. Treat them as such so the
      // MessageBubble renders the <img>. The caller maps the DB
      // content_type to 'image' for the CHECK constraint.
      if (message.sticker?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.sticker.id),
          mediaType: message.sticker.mime_type,
        }
      }
      return empty

    case 'location':
      if (message.location) {
        const loc = message.location
        const locationText = [loc.name, loc.address, `${loc.latitude},${loc.longitude}`]
          .filter(Boolean)
          .join(' - ')
        return { ...empty, contentText: locationText }
      }
      return empty

    case 'reaction':
      return { ...empty, contentText: message.reaction?.emoji || null }

    case 'interactive': {
      // The customer tapped a reply button or a list row on a message
      // we previously sent. Meta delivers `interactive.button_reply` for
      // 3-button messages and `interactive.list_reply` for list messages.
      // Use the human-readable title as contentText so the inbox bubble
      // renders the tap legibly ("Existing customer"), and stash the
      // stable id separately so the Flows engine can route on it.
      const reply =
        message.interactive?.button_reply ?? message.interactive?.list_reply
      if (reply?.id) {
        return {
          ...empty,
          contentText: reply.title || reply.id,
          interactiveReplyId: reply.id,
        }
      }
      return { ...empty, contentText: '[Interactive reply]' }
    }

    case 'button': {
      // Quick-reply tap on a TEMPLATE message. Meta delivers these under
      // their own `button` envelope rather than `interactive` above, so
      // without this case they fell through to `default` and landed in
      // the inbox as "[Unsupported message type: button]" with a null
      // interactiveReplyId — which also meant the Flows engine and the
      // `interactive_reply` automation trigger never saw the tap, so
      // nothing chained off a broadcast reply (issue #478).
      //
      // `payload` is the stable value (the analogue of
      // `button_reply.id`); `text` is the visible label. Prefer the
      // payload for routing and the label for display, each falling
      // back to the other since a template may carry only one.
      const payload = message.button?.payload || null
      const label = message.button?.text || null
      return {
        ...empty,
        contentText: label || payload,
        interactiveReplyId: payload || label,
      }
    }

    default:
      return {
        ...empty,
        contentText: `[Unsupported message type: ${message.type}]`,
      }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processMessage. */
  wasCreated: boolean
}

/**
 * Look a contact up by BSUID. Exact match on the column backing
 * migration 040's unique index — no fuzzy matching, because a BSUID is
 * an opaque identifier with exactly one correct spelling.
 */
async function findContactByWaUserId(
  accountId: string,
  waUserId: string
): Promise<ContactRow | null> {
  const { data, error } = await supabaseAdmin()
    .from('contacts')
    .select('*')
    .eq('account_id', accountId)
    .eq('wa_user_id', waUserId)
    .maybeSingle()

  if (error) {
    console.error('[webhook] BSUID contact lookup failed:', error.message)
    return null
  }
  return data ?? null
}

/**
 * Fields worth writing back onto a contact we just matched, given what
 * this delivery told us. Returns null when nothing changed, so the
 * common case costs no UPDATE.
 *
 * The BSUID backfill is the important one: it stamps the id onto a
 * contact we have only ever known by phone, so the NEXT message from
 * that person — which may well arrive with no phone number at all —
 * still resolves to this same row instead of forking a new one.
 * Likewise a phone backfill upgrades a BSUID-only contact the moment
 * Meta discloses the number, making them reachable by every existing
 * phone-based code path.
 */
function contactIdentityPatch(
  existing: ContactRow,
  identity: WaIdentity
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {}

  // Only ever from a label Meta actually supplied. `identityDisplayName`
  // falls back to the phone number / BSUID, which is the right choice
  // for a brand-new row but would clobber an agent's hand-edited name
  // on every inbound message from a contact with no WhatsApp profile
  // name.
  const name = identity.name || identity.waUsername
  if (name && name !== existing.name) patch.name = name

  if (identity.waUserId && identity.waUserId !== existing.wa_user_id) {
    patch.wa_user_id = identity.waUserId
  }
  if (
    identity.waParentUserId &&
    identity.waParentUserId !== existing.wa_parent_user_id
  ) {
    patch.wa_parent_user_id = identity.waParentUserId
  }
  if (identity.waUsername && identity.waUsername !== existing.wa_username) {
    patch.wa_username = identity.waUsername
  }
  // Only ever fills a blank. An existing number is left alone — the
  // send path's variant retry already owns correcting it, and Meta's
  // formatting differences are not a reason to rewrite it.
  if (identity.phone && !normalizePhone(existing.phone ?? '')) {
    patch.phone = identity.phone
  }

  return Object.keys(patch).length > 0 ? patch : null
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  identity: WaIdentity,
  deferredTasks?: Promise<unknown>[],
): Promise<ContactOutcome | null> {
  // Run BSUID + phone lookups concurrently when both keys are available.
  const [waMatch, phoneMatch] = await Promise.all([
    identity.waUserId ? findContactByWaUserId(accountId, identity.waUserId) : Promise.resolve(null),
    identity.phone ? findExistingContact(supabaseAdmin(), accountId, identity.phone) : Promise.resolve(null),
  ])

  let existingContact: ContactRow | null = waMatch ?? phoneMatch

  if (existingContact) {
    const patch = contactIdentityPatch(existingContact, identity)
    if (patch) {
      const updateTask = Promise.resolve(
        supabaseAdmin()
          .from('contacts')
          .update({ ...patch, updated_at: new Date().toISOString() })
          .eq('id', existingContact.id),
      ).then(({ error: updateError }: { error: { message: string } | null }) => {
        if (updateError) {
          console.error('[webhook] contact identity backfill failed:', updateError.message)
        }
      })
      if (deferredTasks) {
        existingContact = { ...existingContact, ...(patch as Partial<ContactRow>) }
        deferredTasks.push(updateTask)
      } else {
        await updateTask
        existingContact = { ...existingContact, ...(patch as Partial<ContactRow>) }
      }
    }
    return { contact: existingContact, wasCreated: false }
  }

  // Create new contact. account_id is the tenancy column;
  // user_id is the NOT NULL FK audit column (no inbound message
  // has a single "user who created" it — we attribute to the
  // WhatsApp config owner as a stable default).
  //
  // `phone` stays NOT NULL in the schema, so a BSUID-only sender is
  // stored with '' — which migration 022's partial unique index
  // tolerates, and migration 040's BSUID index is what keeps them
  // unique instead.
  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone: identity.phone,
      name: identityDisplayName(identity),
      wa_user_id: identity.waUserId,
      wa_parent_user_id: identity.waParentUserId,
      wa_username: identity.waUsername,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery (or another path)
    // created this contact between our lookup and insert, and a unique
    // index (022's phone, or 040's BSUID) rejected the duplicate.
    // Re-resolve the existing row instead of dropping the message.
    if (isUniqueViolation(createError)) {
      const raced = identity.waUserId
        ? await findContactByWaUserId(accountId, identity.waUserId)
        : null
      if (raced) return { contact: raced, wasCreated: false }
      if (identity.phone) {
        const racedByPhone = await findExistingContact(
          supabaseAdmin(),
          accountId,
          identity.phone
        )
        if (racedByPhone) return { contact: racedByPhone, wasCreated: false }
      }
    }
    console.error('Error creating contact:', createError)
    return null
  }

  return { contact: newContact, wasCreated: true }
}

const CONVERSATION_WEBHOOK_COLUMNS =
  'id, account_id, user_id, contact_id, status, unread_count, last_message_at, assigned_agent_id, ai_autoreply_disabled, ai_reply_count, ai_handoff_summary, created_at'

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
) {
  const { data: existingRows, error: findError } = await supabaseAdmin()
    .from('conversations')
    .select(CONVERSATION_WEBHOOK_COLUMNS)
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1)

  if (findError) {
    console.error('Error finding conversation:', findError)
    return null
  }

  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0], created: false }
  }

  const { data: newConv, error: createError } = await supabaseAdmin()
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
    })
    .select(CONVERSATION_WEBHOOK_COLUMNS)
    .single()

  if (createError) {
    if (isUniqueViolation(createError)) {
      const { data: raced } = await supabaseAdmin()
        .from('conversations')
        .select(CONVERSATION_WEBHOOK_COLUMNS)
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1)
      if (raced && raced.length > 0) {
        return { conversation: raced[0], created: false }
      }
    }
    console.error('Error creating conversation:', createError)
    return null
  }

  return { conversation: newConv, created: true }
}
