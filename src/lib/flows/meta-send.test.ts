import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({
  sendTextMessage: vi.fn(),
  assertConversationInAccount: vi.fn(),
  fromMock: vi.fn(),
}))

vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTextMessage: h.sendTextMessage,
  sendInteractiveButtons: vi.fn(),
  sendInteractiveList: vi.fn(),
  sendMediaMessage: vi.fn(),
}))

vi.mock('@/lib/whatsapp/conversation-scope', () => ({
  assertConversationInAccount: h.assertConversationInAccount,
}))

vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: h.fromMock,
  }),
}))

import { engineSendText } from './meta-send'

describe('engineSendText fast path & safety', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.fromMock.mockImplementation(() => {
      const updateChain = {
        eq: vi.fn().mockImplementation(() => updateChain),
        then: (resolve: (val: { error: null }) => unknown) =>
          Promise.resolve(resolve({ error: null })),
      }
      return {
        insert: vi.fn().mockResolvedValue({ error: null }),
        update: vi.fn().mockReturnValue(updateChain),
      }
    })
  })

  it('skips contact, conversation ownership, and config DB queries when preloaded and fires onMetaAck', async () => {
    h.sendTextMessage.mockResolvedValue({ messageId: 'wamid.sent-123' })
    const onMetaAck = vi.fn()

    const res = await engineSendText({
      accountId: 'acct-1',
      userId: 'user-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      text: 'Hello there!',
      aiGenerated: true,
      preloadedContact: { id: 'contact-1', phone: '919876543210', wa_user_id: null },
      conversationVerified: true,
      preloadedCredentials: { phoneNumberId: 'pn-1', accessToken: 'tok-1' },
      onMetaAck,
    })

    expect(res.whatsapp_message_id).toBe('wamid.sent-123')
    expect(h.assertConversationInAccount).not.toHaveBeenCalled()
    expect(onMetaAck).toHaveBeenCalledTimes(1)

    const queriedTables = h.fromMock.mock.calls.map((c) => c[0])
    expect(queriedTables).not.toContain('contacts')
    expect(queriedTables).not.toContain('whatsapp_config')
    expect(queriedTables).toContain('messages')
    expect(queriedTables).toContain('conversations')
  })

  it('throws loudly if Meta API returns an empty messageId without persisting fake sent rows', async () => {
    h.sendTextMessage.mockResolvedValue({ messageId: '' })

    await expect(
      engineSendText({
        accountId: 'acct-1',
        userId: 'user-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        text: 'Hello there!',
        preloadedContact: { id: 'contact-1', phone: '919876543210', wa_user_id: null },
        conversationVerified: true,
        preloadedCredentials: { phoneNumberId: 'pn-1', accessToken: 'tok-1' },
      }),
    ).rejects.toThrow('WhatsApp API did not return a message confirmation ID')

    expect(h.fromMock).not.toHaveBeenCalled()
  })

  it('does not save failed Meta send as sent', async () => {
    h.sendTextMessage.mockRejectedValue(new Error('Meta API 500'))

    await expect(
      engineSendText({
        accountId: 'acct-1',
        userId: 'user-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        text: 'Hello there!',
        aiGenerated: true,
        repliedToWamid: 'wamid.in-1',
        preloadedContact: { id: 'contact-1', phone: '919876543210', wa_user_id: null },
        conversationVerified: true,
        preloadedCredentials: { phoneNumberId: 'pn-1', accessToken: 'tok-1' },
      }),
    ).rejects.toThrow('Meta API 500')

    expect(h.fromMock).not.toHaveBeenCalled()
  })
})
