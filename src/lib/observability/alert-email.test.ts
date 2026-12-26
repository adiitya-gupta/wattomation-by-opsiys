import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  resetAlertEmailCooldownsForTest,
  sanitizeAlertText,
  sendAlertEmail,
} from './alert-email'

describe('sanitizeAlertText', () => {
  it('scrubs Bearer tokens, OpenAI/Resend/Meta keys, query secrets, and 64-char hex keys', () => {
    const hex64 = 'a'.repeat(64)
    const raw = `Auth Bearer secretTok.123 failed with sk-abcdef123456 re_abcdef123456 EAABwzLixnjYBO12345 https://x.test?access_token=tok999 key=${hex64}`
    const clean = sanitizeAlertText(raw)
    expect(clean).not.toContain('secretTok.123')
    expect(clean).not.toContain('sk-abcdef123456')
    expect(clean).not.toContain('re_abcdef123456')
    expect(clean).not.toContain('EAABwzLixnjYBO12345')
    expect(clean).not.toContain('tok999')
    expect(clean).not.toContain(hex64)
    expect(clean).toContain('[REDACTED]')
  })
})

describe('sendAlertEmail rate limiting', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    resetAlertEmailCooldownsForTest()
    process.env = {
      ...originalEnv,
      RESEND_API_KEY: 're_test_key_12345678',
      ALERT_EMAIL: 'owner@example.com',
    }
    vi.restoreAllMocks()
  })

  it('sends at most 1 email per hour per errorType, while allowing distinct error types', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ id: 'email-1' }), { status: 200 }))

    const t0 = 1_700_000_000_000

    const first = await sendAlertEmail({
      errorType: 'ai_provider_error',
      subject: 'Fail 1',
      text: 'Details 1',
      nowMs: t0,
    })
    expect(first.sent).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // Same errorType 10 minutes later -> suppressed
    const second = await sendAlertEmail({
      errorType: 'ai_provider_error',
      subject: 'Fail 2',
      text: 'Details 2',
      nowMs: t0 + 10 * 60 * 1000,
    })
    expect(second.sent).toBe(false)
    expect(second.rateLimited).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // Different errorType within same hour -> allowed
    const otherType = await sendAlertEmail({
      errorType: 'outbound_send_failed',
      subject: 'Outbound Fail',
      text: 'Details',
      nowMs: t0 + 10 * 60 * 1000,
    })
    expect(otherType.sent).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    // Same errorType 61 minutes later -> allowed again
    const afterCooldown = await sendAlertEmail({
      errorType: 'ai_provider_error',
      subject: 'Fail 3',
      text: 'Details 3',
      nowMs: t0 + 61 * 60 * 1000,
    })
    expect(afterCooldown.sent).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })
})
