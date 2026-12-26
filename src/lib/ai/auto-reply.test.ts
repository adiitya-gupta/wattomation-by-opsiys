import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  sendAlertEmail: vi.fn(),
  checkAccountQuota: vi.fn(),
  checkRateLimit: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    botMessages: [] as {
      id: string
      content_text: string | null
      created_at: string
      status?: string | null
      replied_to_wamid?: string | null
    }[],
    replyLogs: [] as Record<string, unknown>[],
    claim: true as boolean,
    updatePayload: null as Record<string, unknown> | null,
    convUpdatePayload: null as Record<string, unknown> | null,
    rpcCalls: [] as { name: string; args: unknown }[],
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}))
vi.mock('@/lib/observability/alert-email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/observability/alert-email')>()
  return {
    ...actual,
    sendAlertEmail: h.sendAlertEmail,
  }
})
vi.mock('@/lib/billing/quota', () => ({
  checkAccountQuota: h.checkAccountQuota,
  incrementAccountUsage: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: h.checkRateLimit,
  RATE_LIMITS: { aiAutoReplyAccount: { limit: 60, windowMs: 60_000 } },
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        // active auto-responders query
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
          then: (resolve: (val: unknown) => void) =>
            resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      if (table === 'messages') {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.botMessages, error: null }),
          then: (resolve: (val: unknown) => void) =>
            resolve({ data: h.state.botMessages, error: null }),
        }
        return chain
      }
      if (table === 'ai_reply_logs') {
        return {
          insert: (payload: Record<string, unknown>) => {
            h.state.replyLogs.push(payload)
            return Promise.resolve({ error: null })
          },
        }
      }
      // conversations or other tables
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = payload
          if (table === 'conversations') {
            h.state.convUpdatePayload = payload
          }
          return { eq: () => Promise.resolve({ error: null }) }
        },
      }
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: h.state.claim, error: null })
    },
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.inbound-1',
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

beforeEach(() => {
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.botMessages = []
  h.state.replyLogs = []
  h.state.claim = true
  h.state.updatePayload = null
  h.state.convUpdatePayload = null
  h.state.rpcCalls = []
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  })
  h.sendTypingIndicator.mockResolvedValue(undefined)
  h.sendAlertEmail.mockResolvedValue({ sent: true })
  h.checkAccountQuota.mockResolvedValue({ allowed: true })
  h.checkRateLimit.mockResolvedValue({ success: true })
})

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await dispatchInboundToAiReply(ARGS)
    expect(h.retrieveKnowledge).toHaveBeenCalled()
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('stands down when an active message-level automation exists in automation_first mode', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply({ ...ARGS, conversationMode: 'automation_first' })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('stands down when automationReplied is true', async () => {
    await dispatchInboundToAiReply({ ...ARGS, automationReplied: true })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('stands down when a keyword automation matches incoming message in automation_first mode', async () => {
    h.state.autoResponders = [
      { id: 'auto-kw', trigger_type: 'keyword_match', trigger_config: { keywords: ['hi', 'hello'] } } as unknown as { id: string },
    ]
    h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi there' }])
    await dispatchInboundToAiReply({ ...ARGS, conversationMode: 'automation_first' })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('does NOT stand down when an active keyword automation does NOT match incoming message in automation_first mode', async () => {
    h.state.autoResponders = [
      { id: 'auto-kw', trigger_type: 'keyword_match', trigger_config: { keywords: ['refund', 'cancel'] } } as unknown as { id: string },
    ]
    h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'What are your services?' }])
    await dispatchInboundToAiReply({ ...ARGS, conversationMode: 'automation_first' })
    expect(h.engineSendText).toHaveBeenCalled()
  })

  it('does NOT stand down in ai_agent mode even if message-level automation exists (unless automationReplied is true)', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply({ ...ARGS, conversationMode: 'ai_agent' })
    expect(h.generateReply).toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalled()
  })

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    // It still attempts the claim, but the send is skipped.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the per-conversation cap is reached in active cycle', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    h.state.botMessages = [
      {
        id: 'bm-recent',
        content_text: 'Recent response',
        created_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      },
    ]
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('starts a new interaction cycle after 24h inactivity when conversation reached cap previously', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    // Bot message sent 25 hours ago (> 24h inactivity window)
    h.state.botMessages = [
      {
        id: 'bm-old',
        content_text: 'Old response from days ago',
        created_at: new Date(Date.now() - 25 * 3600 * 1000).toISOString(),
      },
    ]
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.convUpdatePayload).toMatchObject({
      ai_reply_count: 0,
      ai_autoreply_disabled: false,
      ai_handoff_summary: null,
    })
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('starts a new cycle when forceAiReply is true even if conversation reached cap', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 3,
    }
    h.state.botMessages = [
      {
        id: 'bm-recent',
        content_text: 'Recent response',
        created_at: new Date(Date.now() - 60 * 1000).toISOString(),
      },
    ]
    await dispatchInboundToAiReply({ ...ARGS, forceAiReply: true })
    expect(h.state.convUpdatePayload).toMatchObject({
      ai_reply_count: 0,
      ai_autoreply_disabled: false,
      ai_handoff_summary: null,
    })
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('always replies to every new customer message even when text is identical to the previous bot reply', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 1,
    }
    const now = Date.now()
    h.state.botMessages = [
      {
        id: 'b1',
        content_text: 'Hello!',
        status: 'sent',
        replied_to_wamid: 'wamid.inbound-0',
        created_at: new Date(now - 10_000).toISOString(),
      },
      { id: 'b2', content_text: 'm2', status: 'sent', replied_to_wamid: 'wamid.old-2', created_at: new Date(now - 20_000).toISOString() },
      { id: 'b3', content_text: 'm3', status: 'sent', replied_to_wamid: 'wamid.old-3', created_at: new Date(now - 30_000).toISOString() },
      { id: 'b4', content_text: 'm4', status: 'sent', replied_to_wamid: 'wamid.old-4', created_at: new Date(now - 40_000).toISOString() },
      { id: 'b5', content_text: 'm5', status: 'sent', replied_to_wamid: 'wamid.old-5', created_at: new Date(now - 50_000).toISOString() },
    ]
    h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
    await dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'wamid.inbound-new' })
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: 'Hello!',
        repliedToWamid: 'wamid.inbound-new',
      }),
    )
  })

  it('prevents double replies when the same inbound wamid already has a sent bot reply', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 1,
    }
    h.state.botMessages = [
      {
        id: 'b1',
        content_text: 'Hello!',
        status: 'sent',
        replied_to_wamid: 'wamid.inbound-1',
        created_at: new Date(Date.now() - 5000).toISOString(),
      },
    ]
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('prevents concurrent double replies for the exact same inbound wamid in flight', async () => {
    let markEntered!: () => void
    const entered = new Promise<void>((r) => {
      markEntered = r
    })
    let releaseGen!: (value: { text: string; handoff: boolean }) => void
    h.generateReply.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseGen = resolve
          markEntered()
        }),
    )

    const p1 = dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'wamid.concurrent-1' })
    await entered
    const p2 = dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'wamid.concurrent-1' })

    releaseGen({ text: 'Only once', handoff: false })
    await Promise.all([p1, p2])

    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('ignores failed bot replies when checking wamid deduplication and inactivity', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    h.state.botMessages = [
      {
        id: 'b-failed',
        content_text: 'Hello!',
        status: 'failed',
        replied_to_wamid: 'wamid.inbound-1',
        created_at: new Date(Date.now() - 5000).toISOString(),
      },
    ]
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — typing indicator (#527)', () => {
  it('shows "typing…" on the inbound wamid before calling the LLM', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.loadAccountMetaCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
    )
    expect(h.sendTypingIndicator).toHaveBeenCalledTimes(1)
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      messageId: 'wamid.inbound-1',
    })
    // Ordering: the indicator goes out while the customer waits on the
    // model, not after the reply is already generated.
    const typingOrder = h.sendTypingIndicator.mock.invocationCallOrder[0]
    const llmOrder = h.generateReply.mock.invocationCallOrder[0]
    expect(typingOrder).toBeLessThan(llmOrder)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('still sends the reply when the indicator request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.sendTypingIndicator.mockRejectedValue(new Error('Meta API error: 400'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('typing indicator failed'),
      expect.any(Error),
    )
    warn.mockRestore()
  })

  it('still sends the reply when the WhatsApp credentials cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.loadAccountMetaCredentials.mockRejectedValue(
      new Error('WhatsApp not configured for this account'),
    )
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('skips the indicator when no inbound wamid is supplied', async () => {
    const { inboundMessageId: _omit, ...legacyArgs } = ARGS
    void _omit
    await dispatchInboundToAiReply(legacyArgs)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('does not fire when a gate short-circuits before the LLM', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, writes a summary, and does not send on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off',
    )
    // No handoff target configured → conversation left unassigned.
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id')
  })

  it('routes to the configured handoff agent on handoff', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    })
  })
})

describe('dispatchInboundToAiReply — provider errors & outbound failures', () => {
  it('retries AI once on transient error and sends the generated reply without fallback when retry succeeds', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.generateReply
      .mockRejectedValueOnce(new Error('Cloudflare AI 429 rate limited'))
      .mockResolvedValueOnce({ text: 'Recovered on retry!', handoff: false })

    await expect(dispatchInboundToAiReply(ARGS)).resolves.not.toThrow()
    expect(h.generateReply).toHaveBeenCalledTimes(2)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: 'Recovered on retry!',
        repliedToWamid: 'wamid.inbound-1',
      }),
    )
    expect(h.sendAlertEmail).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('retries once then sends a simple fallback reply, logs to ai_reply_logs, and emails owner when AI fails twice (without logging secrets)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.generateReply.mockRejectedValue(
      new Error('Cloudflare AI 500 internal server error with sk-secret-abc123456'),
    )

    await expect(dispatchInboundToAiReply(ARGS)).resolves.not.toThrow()
    expect(h.generateReply).toHaveBeenCalledTimes(2)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        aiGenerated: false,
        repliedToWamid: 'wamid.inbound-1',
        text: expect.stringContaining('team has been notified'),
      }),
    )
    expect(h.state.replyLogs).toHaveLength(1)
    expect(h.state.replyLogs[0]).toMatchObject({
      outcome: 'failed',
      error_type: 'ai_provider_error',
      fallback_sent: true,
      attempt_count: 2,
      inbound_wamid: 'wamid.inbound-1',
    })
    expect(String(h.state.replyLogs[0].reason)).not.toContain('sk-secret-abc123456')
    expect(h.sendAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({ errorType: 'ai_provider_error' }),
    )
    errorSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('retries AI quota limit once then sends fallback reply, logs failure, and alerts owner', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.checkAccountQuota.mockResolvedValue({
      allowed: false,
      reason: 'Monthly AI token limit reached',
    })

    await expect(dispatchInboundToAiReply(ARGS)).resolves.not.toThrow()
    expect(h.checkAccountQuota).toHaveBeenCalledTimes(2)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        aiGenerated: false,
        repliedToWamid: 'wamid.inbound-1',
      }),
    )
    expect(h.state.replyLogs).toHaveLength(1)
    expect(h.state.replyLogs[0]).toMatchObject({
      outcome: 'failed',
      error_type: 'ai_token_quota_exceeded',
      fallback_sent: true,
    })
    expect(h.sendAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({ errorType: 'ai_token_quota_exceeded' }),
    )
    warnSpy.mockRestore()
  })

  it('records skipped replies in ai_reply_logs with exact reason', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.replyLogs).toHaveLength(1)
    expect(h.state.replyLogs[0]).toMatchObject({
      outcome: 'skipped',
      error_type: 'auto_reply_disabled',
      inbound_wamid: 'wamid.inbound-1',
    })
  })

  it('catches outbound engineSendText errors, logs failure to DB, and sends alert email without crashing caller', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.generateReply.mockResolvedValue({ text: 'Hello! How can I help you?', handoff: false })
    h.engineSendText.mockRejectedValue(new Error('Meta send failure or DB constraint error'))

    await expect(dispatchInboundToAiReply(ARGS)).resolves.not.toThrow()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.state.replyLogs).toContainEqual(
      expect.objectContaining({
        outcome: 'failed',
        error_type: 'outbound_send_failed',
      }),
    )
    expect(h.sendAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({ errorType: 'outbound_send_failed' }),
    )
    expect(errorSpy).toHaveBeenCalledWith(
      '[ai auto-reply] dispatch failed:',
      expect.any(Error),
    )
    errorSpy.mockRestore()
  })
})

describe('dispatchInboundToAiReply — preloaded fast path & structured latency logging', () => {
  it('reuses preloaded state, forwards Meta credentials cleanly, collects deferredTasks, and logs telemetry without secrets', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const deferredTasks: Promise<unknown>[] = []
    h.generateReply.mockResolvedValue({ text: 'Sure, let us help!', handoff: false, usage: { promptTokens: 50, completionTokens: 20 } })

    await dispatchInboundToAiReply({
      ...ARGS,
      configOwnerUserId: 'owner-user-1',
      preloadedConfig: aiConfig({ apiKey: 'super-secret-ai-key-do-not-log' }),
      preloadedConversation: {
        assigned_agent_id: null,
        ai_autoreply_disabled: false,
        ai_reply_count: 1,
      },
      preloadedContact: { id: 'c-1', name: 'Test User', phone: '919999999999', wa_user_id: null },
      preloadedCredentials: { phoneNumberId: 'pn-pre', accessToken: 'meta-secret-token-do-not-log' },
      preloadedMessages: [{ role: 'user', content: 'Hi, tell me about AI chatbots' }],
      preloadedBotMessages: [],
      preloadedQuota: { allowed: true },
      preloadedRateLimitOk: true,
      preloadedKnowledge: ['Chatbots answer FAQs instantly.'],
      deferredTasks,
      timingTrace: { webhookArrivalWallMs: Date.now() - 250, sigMs: 2, tenantMs: 18, inboundDbMs: 40, flowsAutomationsMs: 30 },
    })

    // Skipped duplicate loaders completely
    expect(h.loadAiConfig).not.toHaveBeenCalled()
    expect(h.buildConversationContext).not.toHaveBeenCalled()
    expect(h.retrieveKnowledge).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()

    // Typing indicator and outbound send both reused preloaded Meta credentials
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-pre',
      accessToken: 'meta-secret-token-do-not-log',
      messageId: 'wamid.inbound-1',
    })
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        userId: 'owner-user-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        aiGenerated: true,
        conversationVerified: true,
        preloadedCredentials: { phoneNumberId: 'pn-pre', accessToken: 'meta-secret-token-do-not-log' },
      }),
    )

    // Structured latency telemetry emitted without secrets
    const latencyLog = infoSpy.mock.calls
      .map((c) => String(c[0]))
      .find((line) => line.startsWith('[whatsapp-ai latency]'))
    expect(latencyLog).toBeDefined()
    expect(latencyLog).not.toContain('super-secret-ai-key-do-not-log')
    expect(latencyLog).not.toContain('meta-secret-token-do-not-log')
    const parsed = JSON.parse(latencyLog!.replace('[whatsapp-ai latency] ', ''))
    expect(parsed.configLoadMs).toBe(0)
    expect(parsed.knowledgeMs).toBe(0)
    expect(parsed.e2eMs).toBeGreaterThanOrEqual(0)

    await Promise.allSettled(deferredTasks)
    expect(deferredTasks.length).toBeGreaterThanOrEqual(1)
    infoSpy.mockRestore()
  })
})
