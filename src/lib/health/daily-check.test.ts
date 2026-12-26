import { describe, it, expect, beforeEach, vi } from 'vitest'
import { encrypt } from '@/lib/whatsapp/encryption'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  verifyPhoneNumber: vi.fn(),
  validateAiCredentials: vi.fn(),
  sendAlertEmail: vi.fn(),
  healthInserts: [] as Record<string, unknown>[],
  waRows: [] as Array<Record<string, unknown>>,
  aiRows: [] as Array<Record<string, unknown>>,
  dbError: null as { message: string } | null,
}))

vi.mock('@/lib/ai/config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ verifyPhoneNumber: h.verifyPhoneNumber }))
vi.mock('@/lib/ai/validate', () => ({ validateAiCredentials: h.validateAiCredentials }))
vi.mock('@/lib/observability/alert-email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/observability/alert-email')>()
  return {
    ...actual,
    sendAlertEmail: h.sendAlertEmail,
  }
})

import { runDailySystemHealthCheck } from './daily-check'
import type { SupabaseClient } from '@supabase/supabase-js'

function mockHealthDb(): SupabaseClient {
  return {
    from: (table: string) => {
      if (table === 'accounts') {
        return {
          select: () => ({
            limit: async () =>
              h.dbError ? { data: null, error: h.dbError } : { data: [{ id: 'acc-1' }], error: null },
          }),
        }
      }
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: async () => ({ data: h.waRows, error: null }),
          }),
        }
      }
      if (table === 'ai_configs') {
        return {
          select: () => ({
            eq: () => ({
              eq: async () => ({ data: h.aiRows, error: null }),
            }),
          }),
        }
      }
      if (table === 'system_health_checks') {
        return {
          insert: async (payload: Record<string, unknown>) => {
            h.healthInserts.push(payload)
            return { error: null }
          },
        }
      }
      throw new Error(`Unexpected table: ${table}`)
    },
  } as unknown as SupabaseClient
}

describe('runDailySystemHealthCheck', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    h.dbError = null
    h.healthInserts = []
    h.waRows = [
      {
        account_id: 'acc-1',
        phone_number_id: 'pn-1',
        access_token: encrypt('EAAG_SUPER_SECRET_META_TOKEN'),
        status: 'connected',
      },
    ]
    h.aiRows = [
      { account_id: 'acc-1', provider: 'openai', model: 'gpt-5.4-mini', is_active: true, auto_reply_enabled: true },
    ]
    h.loadAiConfig.mockResolvedValue({
      provider: 'openai',
      model: 'gpt-5.4-mini',
      baseUrl: null,
      apiKey: 'sk-SUPER-SECRET-AI-KEY',
      systemPrompt: null,
      isActive: true,
      autoReplyEnabled: true,
      autoReplyMaxPerConversation: 15,
      handoffAgentId: null,
      embeddingsApiKey: null,
    })
    h.verifyPhoneNumber.mockResolvedValue({ id: 'pn-1', display_phone_number: '+971501234567' })
    h.validateAiCredentials.mockResolvedValue(undefined)
    h.sendAlertEmail.mockResolvedValue({ sent: true })
  })

  it('returns status ok and sends no alert email when DB, WhatsApp token, and AI API are healthy', async () => {
    const report = await runDailySystemHealthCheck({ db: mockHealthDb() })
    expect(report.status).toBe('ok')
    expect(report.database.ok).toBe(true)
    expect(report.whatsapp.ok).toBe(true)
    expect(report.ai.ok).toBe(true)
    expect(h.sendAlertEmail).not.toHaveBeenCalled()
    expect(h.healthInserts).toHaveLength(1)
    expect(h.healthInserts[0].status).toBe('ok')
  })

  it('emails owner when WhatsApp token is invalid/expired without ever exposing tokens', async () => {
    h.verifyPhoneNumber.mockRejectedValue(
      new Error('Error validating access token EAAG_SUPER_SECRET_META_TOKEN (code 190)'),
    )

    const report = await runDailySystemHealthCheck({ db: mockHealthDb() })
    expect(report.status).toBe('failed')
    expect(report.database.ok).toBe(true)
    expect(report.whatsapp.ok).toBe(false)
    expect(report.ai.ok).toBe(true)
    expect(report.alertSent).toBe(true)
    expect(h.sendAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        errorType: 'daily_health_check',
        text: expect.stringContaining('WhatsApp Token: FAILED'),
      }),
    )
    const emailText = h.sendAlertEmail.mock.calls[0][0].text as string
    expect(emailText).not.toContain('EAAG_SUPER_SECRET_META_TOKEN')
    expect(emailText).not.toContain('sk-SUPER-SECRET-AI-KEY')
  })

  it('emails owner when AI API check or DB check fails', async () => {
    h.validateAiCredentials.mockRejectedValue(
      new Error('401 Unauthorized for Bearer sk-SUPER-SECRET-AI-KEY'),
    )
    const reportAi = await runDailySystemHealthCheck({ db: mockHealthDb() })
    expect(reportAi.status).toBe('failed')
    expect(reportAi.ai.ok).toBe(false)
    expect(h.sendAlertEmail).toHaveBeenCalledTimes(1)
    expect(h.sendAlertEmail.mock.calls[0][0].text).not.toContain('sk-SUPER-SECRET-AI-KEY')

    h.sendAlertEmail.mockClear()
    h.dbError = { message: 'Postgres connection refused' }
    const reportDb = await runDailySystemHealthCheck({ db: mockHealthDb() })
    expect(reportDb.status).toBe('failed')
    expect(reportDb.database.ok).toBe(false)
    expect(h.sendAlertEmail).toHaveBeenCalledTimes(1)
    expect(h.sendAlertEmail.mock.calls[0][0].text).toContain('Database: FAILED')
  })
})
