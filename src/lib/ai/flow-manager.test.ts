import { describe, it, expect, vi } from 'vitest'
import {
  processConversationFlow,
  resolveEffectiveBusinessProfile,
  matchServiceFromCatalog,
  persistFlowState,
  __resetFlowStateColumnCacheForTests,
} from './flow-manager'
import type { AiConfig, ChatMessage, ServiceItem } from './types'
import { DEFAULT_AI_BUSINESS_PROFILE } from './defaults'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/scheduling/availability', () => ({
  getAvailableSlots: vi.fn().mockResolvedValue([
    {
      startTime: '2026-10-28T10:00:00.000Z',
      endTime: '2026-10-28T10:15:00.000Z',
      formattedDate: 'Wed, Oct 28',
      formattedTime: '3:30 PM',
      timezone: 'Asia/Kolkata',
    },
  ]),
  isSlotAvailable: vi.fn().mockResolvedValue(true),
  formatSlotsForWhatsApp: vi.fn().mockReturnValue('1. Wed, Oct 28 at 3:30 PM (IST)'),
  loadSchedulingSettings: vi.fn().mockResolvedValue({
    meeting_duration_minutes: 15,
    timezone: 'Asia/Kolkata',
    default_meeting_link: 'https://meet.google.com/test-link',
  }),
}))

vi.mock('@/lib/scheduling/booking', () => ({
  bookMeeting: vi.fn().mockResolvedValue({
    success: true,
    meeting_id: 'meeting-uuid-123',
    meeting_link: 'https://meet.google.com/confirmed-link',
  }),
  cancelMeeting: vi.fn().mockResolvedValue({ success: true }),
}))

vi.mock('./generate', () => ({
  generateReply: vi.fn().mockResolvedValue({
    text: "Welcome! Before we dive in, what kind of business do you run?",
    handoff: false,
    usage: null,
  }),
}))

function createMockSupabase(initialState: Record<string, unknown> | null = null) {
  let storedRow: Record<string, unknown> | null = initialState
  return {
    from: vi.fn().mockImplementation(() => ({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockImplementation(() =>
            Promise.resolve({ data: storedRow, error: null }),
          ),
          single: vi.fn().mockImplementation(() =>
            Promise.resolve({ data: storedRow, error: null }),
          ),
        }),
      }),
      insert: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
        storedRow = { id: 'qual-123', ...payload }
        return {
          select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({ data: storedRow, error: null }),
          }),
        }
      }),
      update: vi.fn().mockImplementation((updates: Record<string, unknown>) => {
        storedRow = { ...storedRow, ...updates }
        return {
          eq: vi.fn().mockResolvedValue({ error: null }),
        }
      }),
    })),
    __getStored: () => storedRow,
  } as unknown as SupabaseClient
}

describe('Deterministic Conversation Flow Manager', () => {
  const baseConfig: AiConfig = {
    provider: 'openai',
    model: 'gpt-4o',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: 'You are an advisor.',
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 10,
    handoffAgentId: null,
    embeddingsApiKey: null,
  }

  it('resolves OPSIYS default business profile when account matches OPSIYS_ACCOUNT_ID', () => {
    process.env.OPSIYS_ACCOUNT_ID = 'acct-opsiys-1'
    const profile = resolveEffectiveBusinessProfile(baseConfig, 'acct-opsiys-1')
    expect(profile.businessName).toBe('OPSIYS')
    expect(profile.services.length).toBeGreaterThan(3)
  })

  it('resolves custom tenant profile when configured', () => {
    const customConfig: AiConfig = {
      ...baseConfig,
      businessProfile: {
        ...DEFAULT_AI_BUSINESS_PROFILE,
        businessName: 'Dental Care Clinic',
        industry: 'Healthcare',
      },
    }
    const profile = resolveEffectiveBusinessProfile(customConfig, 'acct-dental-99')
    expect(profile.businessName).toBe('Dental Care Clinic')
    expect(profile.industry).toBe('Healthcare')
  })

  it('matches service from catalog accurately', () => {
    const services: ServiceItem[] = [
      {
        id: 's1',
        name: 'Email & Marketing Automation',
        description: 'Drips and workflows',
        benefits: ['save time'],
        keywords: ['email', 'email automation'],
      },
      {
        id: 's2',
        name: 'WhatsApp AI Chatbot',
        description: 'Chatbot 24/7',
        benefits: ['instant response'],
        keywords: ['whatsapp', 'bot'],
      },
    ]

    expect(matchServiceFromCatalog('I need email automation for my store', services)?.id).toBe('s1')
    expect(matchServiceFromCatalog('Tell me about your whatsapp bots', services)?.id).toBe('s2')
    expect(matchServiceFromCatalog('Just saying hello', services)).toBeNull()

    // Verify multi-word and tokenized matching against real button titles
    const multiServices = [
      {
        id: 'srv-ai',
        name: 'AI & Business Automation',
        description: 'AI agents, WhatsApp automation, and business process automation',
        benefits: ['save time'],
        keywords: ['ai', 'automation', 'bot', 'agent'],
      },
      {
        id: 'srv-web',
        name: 'Website & Web Application Development',
        description: 'Business websites and web apps',
        benefits: ['modern presence'],
        keywords: [],
      },
      {
        id: 'srv-seo',
        name: 'SEO & Digital Marketing',
        description: 'Technical SEO and marketing',
        benefits: ['grow traffic'],
        keywords: [],
      },
    ]

    expect(matchServiceFromCatalog('AI & Automation', multiServices)?.id).toBe('srv-ai')
    expect(matchServiceFromCatalog('Marketing & SEO', multiServices)?.id).toBe('srv-seo')
    expect(matchServiceFromCatalog('Web & Development', multiServices)?.id).toBe('srv-web')

    // Normalized ID matches (button ID prefixes / slugs)
    expect(matchServiceFromCatalog('btn_srv_ai', multiServices)?.id).toBe('srv-ai')
    expect(matchServiceFromCatalog('btn-seo', multiServices)?.id).toBe('srv-seo')
    expect(matchServiceFromCatalog('srv_web', multiServices)?.id).toBe('srv-web')
  })

  it('Stage B: Immediately acknowledges selected service with benefit and exactly 2 options', async () => {
    process.env.OPSIYS_ACCOUNT_ID = 'acct-opsiys-1'
    const db = createMockSupabase()

    const messages: ChatMessage[] = [
      { role: 'user', content: 'We need email automation for our business' },
    ]

    const result = await processConversationFlow({
      db,
      accountId: 'acct-opsiys-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      messages,
      config: baseConfig,
      contactName: 'Alex',
    })

    expect(result.handoff).toBe(false)
    expect(result.state.currentStage).toBe('STAGE_B_ACKNOWLEDGE_SERVICE')
    expect(result.state.selectedServiceName).toBe('Email & Marketing Automation')
    expect(result.state.benefitsExplained).toBe(true)

    // Must offer the two clear options
    expect(result.text).toContain('Great choice!')
    expect(result.text).toContain('Email & Marketing Automation')
    expect(result.text).toContain('1. Explore pricing')
    expect(result.text).toContain('2. Book a consultation')
  })

  it('Stage C: Directly handles pricing inquiry when customer asks for pricing or chooses option 1', async () => {
    process.env.OPSIYS_ACCOUNT_ID = 'acct-opsiys-1'

    // Customer already has email automation selected, then asks "What is your pricing?"
    const existingState = {
      state: 'REQUIREMENT_DISCOVERY',
      flow_state: {
        currentFlow: 'service_to_conversion',
        currentStage: 'STAGE_B_ACKNOWLEDGE_SERVICE',
        servicesIdentified: ['Email & Marketing Automation'],
        selectedService: 'email-automation',
        selectedServiceName: 'Email & Marketing Automation',
        informationCollected: {},
        lastQuestionAsked: null,
        optionsOffered: ['1. Explore pricing', '2. Book a consultation'],
        selectedOption: null,
        discoveryQuestionsAsked: 0,
        pricingRequested: false,
        consultationRequested: false,
        benefitsExplained: true,
        pricingDiscussed: false,
        pendingBooking: {},
        status: 'in_progress',
      },
    }
    const dbWithState = createMockSupabase(existingState)

    const messages: ChatMessage[] = [
      { role: 'user', content: 'We need email automation' },
      { role: 'assistant', content: '1. Explore pricing\n2. Book a consultation' },
      { role: 'user', content: '1' }, // user selects Option 1
    ]

    const result = await processConversationFlow({
      db: dbWithState,
      accountId: 'acct-opsiys-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      messages,
      config: baseConfig,
    })

    expect(result.state.currentStage).toBe('STAGE_C_PRICING')
    expect(result.state.pricingDiscussed).toBe(true)
    expect(result.text).toContain('Starter Automation')
    expect(result.text).toContain('$499')
    expect(result.text).toContain('consultation')
  })

  it('Stage D: Directly initiates consultation path when customer selects option 2 or asks to book a call', async () => {
    process.env.OPSIYS_ACCOUNT_ID = 'acct-opsiys-1'
    const existingState = {
      state: 'REQUIREMENT_DISCOVERY',
      flow_state: {
        currentFlow: 'service_to_conversion',
        currentStage: 'STAGE_B_ACKNOWLEDGE_SERVICE',
        servicesIdentified: ['Email & Marketing Automation'],
        selectedService: 'email-automation',
        selectedServiceName: 'Email & Marketing Automation',
        informationCollected: {},
        lastQuestionAsked: null,
        optionsOffered: ['1. Explore pricing', '2. Book a consultation'],
        selectedOption: null,
        discoveryQuestionsAsked: 0,
        pricingRequested: false,
        consultationRequested: false,
        benefitsExplained: true,
        pricingDiscussed: false,
        pendingBooking: {},
        status: 'in_progress',
      },
    }
    const db = createMockSupabase(existingState)

    const messages: ChatMessage[] = [
      { role: 'user', content: 'We need email automation' },
      { role: 'assistant', content: '1. Explore pricing\n2. Book a consultation' },
      { role: 'user', content: '2. Book a consultation' },
    ]

    const result = await processConversationFlow({
      db,
      accountId: 'acct-opsiys-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      messages,
      config: baseConfig,
    })

    expect(result.state.currentStage).toBe('SLOT_SELECTION')
    expect(result.state.consultationRequested).toBe(true)
    expect(result.text).toContain('Wed, Oct 28 at 3:30 PM')
  })

  it('Confirms meeting only after successful booking operation', async () => {
    process.env.OPSIYS_ACCOUNT_ID = 'acct-opsiys-1'
    const schedulingState = {
      state: 'SLOT_SELECTION',
      proposed_slots: [
        {
          startTime: '2026-10-28T10:00:00.000Z',
          endTime: '2026-10-28T10:15:00.000Z',
          formattedDate: 'Wed, Oct 28',
          formattedTime: '3:30 PM',
          timezone: 'Asia/Kolkata',
        },
      ],
      flow_state: {
        currentFlow: 'service_to_conversion',
        currentStage: 'SLOT_SELECTION',
        servicesIdentified: ['Email & Marketing Automation'],
        selectedService: 'email-automation',
        selectedServiceName: 'Email & Marketing Automation',
        informationCollected: {},
        lastQuestionAsked: null,
        optionsOffered: [],
        selectedOption: null,
        discoveryQuestionsAsked: 0,
        pricingRequested: false,
        consultationRequested: true,
        benefitsExplained: true,
        pricingDiscussed: false,
        pendingBooking: {},
        status: 'in_progress',
      },
    }
    const db = createMockSupabase(schedulingState)

    const messages: ChatMessage[] = [
      { role: 'user', content: 'Option 1 please' }, // selecting proposed slot 1
    ]

    const result = await processConversationFlow({
      db,
      accountId: 'acct-opsiys-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      messages,
      config: baseConfig,
      contactName: 'David',
    })

    expect(result.bookedMeetingId).toBe('meeting-uuid-123')
    expect(result.state.currentStage).toBe('MEETING_BOOKED')
    expect(result.state.status).toBe('completed')
    expect(result.text).toContain('confirmed')
    expect(result.text).toContain('Wed, Oct 28')
  })

  it('Respects STOP/opt-out immediately without asking questions', async () => {
    const db = createMockSupabase()
    const messages: ChatMessage[] = [{ role: 'user', content: 'STOP messaging me' }]

    const result = await processConversationFlow({
      db,
      accountId: 'acct-any',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      messages,
      config: baseConfig,
    })

    expect(result.handoff).toBe(true)
    expect(result.state.currentStage).toBe('OPT_OUT')
    expect(result.state.status).toBe('paused')
    expect(result.text.toLowerCase()).toContain('unsubscribed')
  })

  it('Respects human agent request immediately', async () => {
    const db = createMockSupabase()
    const messages: ChatMessage[] = [{ role: 'user', content: 'Can I talk to a human agent please?' }]

    const result = await processConversationFlow({
      db,
      accountId: 'acct-any',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      messages,
      config: baseConfig,
    })

    expect(result.handoff).toBe(true)
    expect(result.state.currentStage).toBe('HUMAN_HANDOFF')
    expect(result.state.status).toBe('handed_off')
    expect(result.text).toContain('human team members')
  })

  it('Enforces discovery question limit: does not loop qualification forever', async () => {
    const db = createMockSupabase({
      flow_state: {
        currentFlow: 'service_to_conversion',
        currentStage: 'STAGE_A_UNDERSTAND',
        servicesIdentified: [],
        selectedService: null,
        selectedServiceName: null,
        informationCollected: {},
        lastQuestionAsked: 'What do you do?',
        optionsOffered: [],
        selectedOption: null,
        discoveryQuestionsAsked: 2, // limit of 2 reached!
        pricingRequested: false,
        consultationRequested: false,
        benefitsExplained: false,
        pricingDiscussed: false,
        pendingBooking: {},
        status: 'in_progress',
      },
    })

    const messages: ChatMessage[] = [
      { role: 'user', content: 'We are trying to grow our business' },
    ]

    const result = await processConversationFlow({
      db,
      accountId: 'acct-any',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      messages,
      config: baseConfig,
    })

    // Should NOT ask another discovery question; should present service options
    expect(result.text).toContain('Which of our core services would make the biggest difference')
  })

  describe('Work Email Collection & Multi-Turn Conversation Continuity', () => {
    const services: ServiceItem[] = [
      { id: 'srv-1', name: 'WhatsApp Automation & AI Chatbots', description: 'Automate WhatsApp conversations', keywords: ['whatsapp', 'bot'], benefits: ['save time and improve conversions'] },
      { id: 'srv-2', name: 'Email & Marketing Automation', description: 'Automate email marketing and campaigns', keywords: ['email', 'campaign'], benefits: ['nurture leads automatically'] },
      { id: 'srv-3', name: 'Modern Web & Application Development', description: 'Custom full-stack web applications', keywords: ['web', 'app'], benefits: ['high performance modern UI'] },
    ]

    it('matchServiceFromCatalog does not false-positive on customer stating their work email', () => {
      expect(matchServiceFromCatalog('siddharth@boyz.com', services)).toBeNull()
      expect(matchServiceFromCatalog('My work email is siddharth@boyz.com', services)).toBeNull()
      expect(matchServiceFromCatalog('Here is my email: siddharth@example.com', services)).toBeNull()
      expect(matchServiceFromCatalog('email: contact@company.io', services)).toBeNull()

      // Should still match when real email service intent is expressed
      const emailService = matchServiceFromCatalog('We need email marketing automation for our leads', services)
      expect(emailService).not.toBeNull()
      expect(emailService?.id).toBe('srv-2')
    })

    it('Traces complete multi-turn conversation past work-email step through service selection and pricing', async () => {
      const contactUpdates: Record<string, unknown> = {}
      let storedRow: Record<string, unknown> | null = null
      const mockDb = {
        from: vi.fn().mockImplementation((table: string) => {
          if (table === 'contacts') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'contact-1', user_id: 'user-1', name: 'Siddharth' }, error: null }),
                  }),
                }),
              }),
              update: vi.fn().mockImplementation((updates: Record<string, unknown>) => {
                Object.assign(contactUpdates, updates)
                return {
                  eq: vi.fn().mockResolvedValue({ error: null }),
                }
              }),
            }
          }
          if (table === 'conversations') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'conv-1', user_id: 'user-1' }, error: null }),
                  }),
                }),
              }),
            }
          }
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockImplementation(() =>
                  Promise.resolve({ data: storedRow, error: null }),
                ),
                single: vi.fn().mockImplementation(() =>
                  Promise.resolve({ data: storedRow, error: null }),
                ),
              }),
            }),
            insert: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
              storedRow = { id: 'qual-test-123', ...payload }
              return {
                select: vi.fn().mockReturnValue({
                  single: vi.fn().mockResolvedValue({ data: storedRow, error: null }),
                }),
              }
            }),
            update: vi.fn().mockImplementation((updates: Record<string, unknown>) => {
              storedRow = { ...storedRow, ...updates }
              return {
                eq: vi.fn().mockResolvedValue({ error: null }),
              }
            }),
          }
        }),
      } as unknown as SupabaseClient

      // Step 1: Customer sends work email in response to "Thanks Siddharth Pandey! What's your work email?"
      const messagesTurn1: ChatMessage[] = [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: "Welcome! What's your name?" },
        { role: 'user', content: 'Siddharth Pandey' },
        { role: 'assistant', content: "Thanks Siddharth Pandey! What's your work email?" },
        { role: 'user', content: 'siddharth@boyz.com' },
      ]

      const testConfig: AiConfig = {
        ...baseConfig,
        businessProfile: {
          ...DEFAULT_AI_BUSINESS_PROFILE,
          services,
        },
      }

      const resultTurn1 = await processConversationFlow({
        db: mockDb,
        accountId: 'acct-opsiys',
        conversationId: 'conv-123',
        contactId: 'contact-123',
        messages: messagesTurn1,
        config: testConfig,
        contactName: 'Siddharth Pandey',
      })

      // Verification 1: Email extracted & persisted to contacts table
      expect(resultTurn1.state.informationCollected['email']).toBe('siddharth@boyz.com')
      expect(contactUpdates.email).toBe('siddharth@boyz.com')

      // Verification 2: Does NOT false-positive match Email Marketing service
      expect(resultTurn1.state.selectedService).toBeNull()

      // Verification 3: Acknowledges email receipt by name, presents service catalog, and does NOT hand off or halt
      expect(resultTurn1.handoff).toBe(false)
      expect(resultTurn1.text).toContain('Thanks Siddharth Pandey!')
      expect(resultTurn1.text).toContain('noted your work email (siddharth@boyz.com)')
      expect(resultTurn1.text).toContain('Which of our core services would make the biggest difference')
      expect(resultTurn1.state.currentStage).toBe('STAGE_A_UNDERSTAND')

      // Step 2: Customer replies with service selection (e.g. "1" or "WhatsApp Automation")
      const messagesTurn2: ChatMessage[] = [
        ...messagesTurn1,
        { role: 'assistant', content: resultTurn1.text },
        { role: 'user', content: 'WhatsApp Automation' },
      ]

      const resultTurn2 = await processConversationFlow({
        db: mockDb,
        accountId: 'acct-opsiys',
        conversationId: 'conv-123',
        contactId: 'contact-123',
        messages: messagesTurn2,
        config: testConfig,
        contactName: 'Siddharth Pandey',
      })

      // Verification 4: Clean transition to STAGE_B_ACKNOWLEDGE_SERVICE
      expect(resultTurn2.handoff).toBe(false)
      expect(resultTurn2.state.currentStage).toBe('STAGE_B_ACKNOWLEDGE_SERVICE')
      expect(resultTurn2.state.selectedServiceName).toContain('WhatsApp Automation')
      expect(resultTurn2.text).toContain('1. Explore pricing')
      expect(resultTurn2.text).toContain('2. Book a consultation')

      // Step 3: Customer replies with "1" to explore pricing
      const messagesTurn3: ChatMessage[] = [
        ...messagesTurn2,
        { role: 'assistant', content: resultTurn2.text },
        { role: 'user', content: '1' },
      ]

      const resultTurn3 = await processConversationFlow({
        db: mockDb,
        accountId: 'acct-opsiys',
        conversationId: 'conv-123',
        contactId: 'contact-123',
        messages: messagesTurn3,
        config: testConfig,
        contactName: 'Siddharth Pandey',
      })

      // Verification 5: Clean transition to STAGE_C_PRICING without halting
      expect(resultTurn3.handoff).toBe(false)
      expect(resultTurn3.state.currentStage).toBe('STAGE_C_PRICING')
      expect(resultTurn3.text).toBeTruthy()
    })
  })

  describe('Authoritative Service Catalog & Handover Acceptance', () => {
    const configuredServices = [
      {
        id: 'srv-ai-1',
        name: 'AI & Business Automation',
        description:
          'AI agents, WhatsApp automation, automated customer support, lead qualification, CRM workflows, and appointment scheduling',
        benefits: ['Reduce repetitive manual work', 'respond to leads faster'],
        keywords: ['ai', 'automation', 'bot', 'agent'],
      },
      {
        id: 'srv-web-2',
        name: 'Website & Web Application Development',
        description: 'Business websites, landing pages, custom web applications, and ongoing maintenance',
        benefits: ['Establish a professional online presence', 'improve customer enquiries'],
        keywords: ['web', 'website', 'app'],
      },
    ]

    const tenantConfig: AiConfig = {
      ...baseConfig,
      businessProfile: {
        ...DEFAULT_AI_BUSINESS_PROFILE,
        businessName: 'Opsiys Automation Labs',
        services: configuredServices,
      },
    }

    it('purges obsolete or stale default service (e.g. srv-1 / General Consultation) when deserializing from DB', async () => {
      // Stale record simulated from old default fallback
      const staleQualificationRow = {
        id: 'qual-stale-1',
        account_id: 'acct-custom-tenant',
        contact_id: 'contact-test',
        conversation_id: 'conv-test-1',
        state: 'LEAD_QUALIFIED',
        requested_service: 'General Consultation & Services',
        qualification_notes:
          'Service: General Consultation & Services | Stage: STAGE_B_ACKNOWLEDGE_SERVICE\n---\n{"currentFlow":"service_to_conversion","currentStage":"STAGE_B_ACKNOWLEDGE_SERVICE","servicesIdentified":["General Consultation & Services"],"selectedService":"srv-1","selectedServiceName":"General Consultation & Services","informationCollected":{},"optionsOffered":["1. Explore pricing","2. Book a consultation"],"benefitsExplained":true}',
      }

      const db = createMockSupabase(staleQualificationRow)

      const result = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: 'conv-test-1',
        contactId: 'contact-test',
        messages: [{ role: 'user', content: 'AI & Automation' }],
        config: tenantConfig,
        contactName: 'Sarah',
      })

      // Must purge General Consultation and cleanly adopt AI & Business Automation
      expect(result.state.selectedService).toBe('srv-ai-1')
      expect(result.state.selectedServiceName).toBe('AI & Business Automation')
      expect(result.text).not.toContain('General Consultation')
      expect(result.text).toContain('AI & Business Automation')
      expect(result.text).toContain('What are you looking to automate in your business right now?')
    })

    it('customer selects AI & Automation: acknowledges configured service details and asks consultative goal question', async () => {
      const db = createMockSupabase(null)

      const result = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: 'conv-test-2',
        contactId: 'contact-test',
        messages: [{ role: 'user', content: 'AI & Automation' }],
        config: tenantConfig,
        contactName: 'Michael',
      })

      expect(result.handoff).toBe(false)
      expect(result.state.selectedService).toBe('srv-ai-1')
      expect(result.state.selectedServiceName).toBe('AI & Business Automation')
      expect(result.text).toContain('Thanks for your interest in our AI & Business Automation services')
      expect(result.text).toContain('What are you looking to automate in your business right now?')
      expect(result.text).toContain('1. Explore pricing')
      expect(result.text).toContain('2. Book a consultation')
      expect(result.text).not.toContain('General Consultation')
    })

    it('customer specifies high traffic requirement: retains service and records requirement for LLM follow-up', async () => {
      // Step 1: Customer selected service
      const db = createMockSupabase(null)

      const turn1 = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: 'conv-test-3',
        contactId: 'contact-test',
        messages: [{ role: 'user', content: 'AI & Automation' }],
        config: tenantConfig,
        contactName: 'David',
      })

      // Step 2: Customer responds "I want to handle high traffic"
      const turn2 = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: 'conv-test-3',
        contactId: 'contact-test',
        messages: [
          { role: 'user', content: 'AI & Automation' },
          { role: 'assistant', content: turn1.text },
          { role: 'user', content: 'I want to handle high traffic' },
        ],
        config: tenantConfig,
        contactName: 'David',
      })

      expect(turn2.handoff).toBe(false)
      expect(turn2.state.selectedService).toBe('srv-ai-1')
      expect(turn2.state.selectedServiceName).toBe('AI & Business Automation')
      expect(turn2.state.informationCollected['requirements']).toContain('I want to handle high traffic')
      expect(turn2.text).not.toContain('General Consultation')
      expect(turn2.text).not.toContain('1. AI & Business Automation\n2. Website & Web Application')
    })

    it('handles customer service transition when customer switches interest', async () => {
      const db = createMockSupabase(null)

      // Turn 1: Customer chose AI & Automation
      const turn1 = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: 'conv-test-4',
        contactId: 'contact-test',
        messages: [{ role: 'user', content: 'AI & Automation' }],
        config: tenantConfig,
      })
      expect(turn1.state.selectedServiceName).toBe('AI & Business Automation')

      // Turn 2: Customer changes their mind and asks about Web Development
      const turn2 = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: 'conv-test-4',
        contactId: 'contact-test',
        messages: [
          { role: 'user', content: 'AI & Automation' },
          { role: 'assistant', content: turn1.text },
          { role: 'user', content: 'Actually tell me about your Web Development' },
        ],
        config: tenantConfig,
      })

      expect(turn2.state.selectedService).toBe('srv-web-2')
      expect(turn2.state.selectedServiceName).toBe('Website & Web Application Development')
      expect(turn2.text).toContain('Website & Web Application Development')
    })

    it('does not silently substitute default service on unmapped service attempt; asks for clarification', async () => {
      const db = createMockSupabase(null)

      const result = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: 'conv-test-5',
        contactId: 'contact-test',
        messages: [
          { role: 'assistant', content: 'Which service are you interested in? Please select an option.' },
          { role: 'user', content: 'btn_unmapped_unknown' },
        ],
        config: tenantConfig,
      })

      expect(result.state.selectedService).toBeNull()
      expect(result.text).not.toContain('General Consultation')
      expect(result.text).toContain('To make sure I get you the right information, which of our services are you interested in?')
      expect(result.text).toContain('1. AI & Business Automation')
      expect(result.text).toContain('2. Website & Web Application Development')
    })

    it('MANDATORY REGRESSION: full sequence Web & Development -> Pricing -> Yes consultant -> I told website development', async () => {
      // Setup tenant config with realistic service keywords and pricing packages
      const regressionConfig: AiConfig = {
        ...baseConfig,
        businessProfile: {
          ...DEFAULT_AI_BUSINESS_PROFILE,
          businessName: 'OPSIYS Tech Agency',
          services: [
            {
              id: 'srv-1',
              name: 'AI & Business Automation',
              description: 'AI agents, WhatsApp bots, and CRM automation',
              benefits: ['Save 20+ hours a week', 'Automate customer support'],
              keywords: ['service', 'consultation', 'help', 'services', 'work'], // realistic legacy keyword noise
            },
            {
              id: 'srv-web-2',
              name: 'Website & Web Application Development',
              description: 'Custom web apps, high-converting landing pages, and redesigns',
              benefits: ['Professional web presence', 'Convert visitors to paying clients'],
              keywords: ['website', 'web dev', 'web application'],
            },
          ],
          pricingPackages: [
            {
              id: 'pkg-web-1',
              name: 'Web Development Standard',
              price: '$1,499',
              billingPeriod: 'one-time setup',
              serviceId: 'srv-web-2',
              description: 'Full custom responsive website with modern CMS and SEO',
              features: ['Responsive UI', 'SEO ready', 'Fast delivery'],
            },
            {
              id: 'pkg-ai-1',
              name: 'AI Automation Starter',
              price: '$999',
              billingPeriod: 'per month',
              serviceId: 'srv-1',
              description: '24/7 AI chatbot with lead qualification and CRM sync',
              features: ['WhatsApp integration', 'Lead qualification'],
            },
          ],
        },
      }

      const db = createMockSupabase(null)
      const convId = 'conv-regression-web-dev'
      const contactId = 'contact-client-1'

      // Step 1: Customer sends "Web & Development"
      const messagesTurn1: ChatMessage[] = [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hi! Welcome to OPSIYS. Which service are you interested in?' },
        { role: 'user', content: 'Web & Development' },
      ]

      const turn1 = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: convId,
        contactId,
        messages: messagesTurn1,
        config: regressionConfig,
        contactName: 'Alex',
      })

      // Verification 1: AI acknowledges Website & Web Development only
      expect(turn1.state.selectedService).toBe('srv-web-2')
      expect(turn1.state.selectedServiceName).toBe('Website & Web Application Development')
      expect(turn1.state.currentStage).toBe('STAGE_B_ACKNOWLEDGE_SERVICE')
      expect(turn1.text).toContain('Website & Web Application Development')
      expect(turn1.text).not.toContain('AI & Business Automation')
      expect(turn1.text).toContain('1. Explore pricing')
      expect(turn1.text).toContain('2. Book a consultation')

      // Step 2: Customer replies "1" to explore pricing
      const messagesTurn2: ChatMessage[] = [
        ...messagesTurn1,
        { role: 'assistant', content: turn1.text },
        { role: 'user', content: '1' },
      ]

      const turn2 = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: convId,
        contactId,
        messages: messagesTurn2,
        config: regressionConfig,
        contactName: 'Alex',
      })

      // Verification 2: AI provides configured website development pricing
      expect(turn2.state.selectedService).toBe('srv-web-2')
      expect(turn2.state.selectedServiceName).toBe('Website & Web Application Development')
      expect(turn2.state.currentStage).toBe('STAGE_C_PRICING')
      expect(turn2.state.pricingRequested).toBe(true)
      expect(turn2.text).toContain('Web Development Standard')
      expect(turn2.text).toContain('$1,499')
      expect(turn2.text).not.toContain('AI Automation Starter')

      // Step 3: Customer replies "Yes consultant"
      const messagesTurn3: ChatMessage[] = [
        ...messagesTurn2,
        { role: 'assistant', content: turn2.text },
        { role: 'user', content: 'Yes consultant' },
      ]

      const turn3 = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: convId,
        contactId,
        messages: messagesTurn3,
        config: regressionConfig,
        contactName: 'Alex',
      })

      // Verification 3: Retains Website & Web Development, transitions to consultation/slots, DOES NOT switch to AI & Automation
      expect(turn3.state.selectedService).toBe('srv-web-2')
      expect(turn3.state.selectedServiceName).toBe('Website & Web Application Development')
      expect(turn3.state.consultationRequested).toBe(true)
      expect(turn3.state.currentStage).toBe('SLOT_SELECTION')
      expect(turn3.text).not.toContain('AI & Business Automation')
      expect(turn3.text).not.toContain('Thanks for your interest in our AI & Business Automation')
      expect(turn3.text).toContain('consultation')

      // Step 4: Customer says "I told website development"
      const messagesTurn4: ChatMessage[] = [
        ...messagesTurn3,
        { role: 'assistant', content: turn3.text },
        { role: 'user', content: 'I told website development' },
      ]

      const turn4 = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: convId,
        contactId,
        messages: messagesTurn4,
        config: regressionConfig,
        contactName: 'Alex',
      })

      // Verification 4: Acknowledges correction, retains Website & Web Development, continues consultation without restarting greeting
      expect(turn4.state.selectedService).toBe('srv-web-2')
      expect(turn4.state.selectedServiceName).toBe('Website & Web Application Development')
      expect(turn4.text).toContain('My apologies for the confusion')
      expect(turn4.text).toContain('Website & Web Application Development')
      // Must NOT restart Stage B introduction greeting
      expect(turn4.text).not.toContain('Great choice! Thanks for your interest in our Website & Web Application Development services')
      // Must continue scheduling/consultation workflow
      expect(turn4.text).toContain('consultation')
    })
  })

  describe('Latency Optimizations & Safety Caching', () => {
    it('skips loadSchedulingSettings on non-scheduling discovery turns and respects maxTokens/deferPersist', async () => {
      const { loadSchedulingSettings } = await import('@/lib/scheduling/availability')
      const { generateReply } = await import('./generate')
      vi.mocked(loadSchedulingSettings).mockClear()
      vi.mocked(generateReply).mockClear()

      const qualRow = {
        id: 'qual-opt-1',
        account_id: 'acct-custom-tenant',
        contact_id: 'contact-test',
        conversation_id: 'conv-opt-1',
        state: 'NEW_LEAD',
        qualification_notes: null,
        proposed_slots: [],
      }
      const db = createMockSupabase(qualRow)
      const timingSpy = vi.fn()

      const res = await processConversationFlow({
        db,
        accountId: 'acct-custom-tenant',
        conversationId: 'conv-opt-1',
        contactId: 'contact-test',
        messages: [{ role: 'user', content: 'Hello, we run a coaching institute' }],
        config: {
          ...baseConfig,
          businessProfile: {
            ...DEFAULT_AI_BUSINESS_PROFILE,
            businessName: 'Opsiys Labs',
          },
        },
        contactName: 'Adi',
        preloadedQualification: qualRow,
        deferPersist: true,
        maxTokens: 280,
        knowledge: ['We automate lead capture on WhatsApp.'],
        onLlmTiming: timingSpy,
      })

      expect(loadSchedulingSettings).not.toHaveBeenCalled()
      expect(vi.mocked(generateReply)).toHaveBeenCalledWith(
        expect.objectContaining({
          maxTokens: 280,
          systemPrompt: expect.stringContaining('RELEVANT KNOWLEDGE BASE EXCERPTS'),
        }),
      )
      expect(timingSpy).toHaveBeenCalledTimes(1)
      expect(res.pendingPersist).toBeDefined()
      await res.pendingPersist
    })

    it('caches missing flow_state column (42703) across persistFlowState calls', async () => {
      __resetFlowStateColumnCacheForTests()
      const updatePayloads: Array<Record<string, unknown>> = []
      const db = {
        from: () => ({
          update: (payload: Record<string, unknown>) => {
            updatePayloads.push({ ...payload })
            return {
              eq: async () => {
                if ('flow_state' in payload) {
                  return { error: { code: '42703', message: 'column flow_state does not exist' } }
                }
                return { error: null }
              },
            }
          },
        }),
      } as unknown as SupabaseClient

      const sampleState = {
        currentFlow: 'service_to_conversion' as const,
        currentStage: 'STAGE_A_UNDERSTAND' as const,
        servicesIdentified: [],
        selectedService: null,
        selectedServiceName: null,
        informationCollected: {},
        lastQuestionAsked: null,
        optionsOffered: [],
        selectedOption: null,
        discoveryQuestionsAsked: 0,
        pricingRequested: false,
        consultationRequested: false,
        benefitsExplained: false,
        pricingDiscussed: false,
        pendingBooking: {},
        status: 'in_progress' as const,
      }

      await persistFlowState(db, 'q-1', sampleState, 'REQUIREMENT_DISCOVERY')
      expect(updatePayloads).toHaveLength(2)
      expect('flow_state' in updatePayloads[0]).toBe(true)
      expect('flow_state' in updatePayloads[1]).toBe(false)

      await persistFlowState(db, 'q-1', sampleState, 'REQUIREMENT_DISCOVERY')
      // Third write went straight without flow_state (no retry needed!)
      expect(updatePayloads).toHaveLength(3)
      expect('flow_state' in updatePayloads[2]).toBe(false)
      __resetFlowStateColumnCacheForTests()
    })
  })

  describe('Post-discovery Q&A and single pricing/consultation offer', () => {
    it('answers 3 different questions directly instead of repeating the stuck wrap-up template (9104af11 regression)', async () => {
      const { generateReply } = await import('./generate')
      const genMock = vi.mocked(generateReply)
      genMock.mockReset()
      genMock
        .mockResolvedValueOnce({
          text: 'OPSIYS is an AI automation and digital solutions agency specializing in WhatsApp AI agents and workflow automation.',
          handoff: false,
          usage: null,
        })
        .mockResolvedValueOnce({
          text: "I'm doing great, thank you for asking! How can I help you today?",
          handoff: false,
          usage: null,
        })
        .mockResolvedValueOnce({
          text: 'Yes, we integrate with popular CRMs, webhooks, and custom APIs depending on your workflow.',
          handoff: false,
          usage: null,
        })

      const stuckQualificationRow = {
        id: 'b6570362-7a01-44ef-a087-f818249f6742',
        account_id: '7498de6d-f333-457d-8545-ef34fdd10c54',
        contact_id: '67e7215a-5232-4b39-81ac-5d7dd53d6a21',
        conversation_id: '9104af11-8b45-410c-97f4-0d119134956c',
        state: 'LEAD_QUALIFIED',
        requested_service: 'AI & Business Automation',
        qualification_notes:
          'Service: AI & Business Automation | Stage: STAGE_B_ACKNOWLEDGE_SERVICE\n---\n' +
          JSON.stringify({
            currentFlow: 'service_to_conversion',
            currentStage: 'STAGE_B_ACKNOWLEDGE_SERVICE',
            servicesIdentified: ['Website & Web Application Development', 'AI & Business Automation'],
            selectedService: 'srv-1',
            selectedServiceName: 'AI & Business Automation',
            informationCollected: { requirements: 'Hello; At 5pm; But i want to know about opsiys' },
            lastQuestionAsked: 'Previous reply',
            optionsOffered: ['1. Explore pricing', '2. Book a consultation'],
            selectedOption: '1. Explore pricing',
            discoveryQuestionsAsked: 2,
            pricingRequested: true,
            consultationRequested: true,
            benefitsExplained: true,
            pricingDiscussed: true,
            pendingBooking: { selectedSlot: '2026-12-04T03:55:00.000Z' },
            status: 'completed',
          }),
        proposed_slots: [],
      }

      const tenantConfig: AiConfig = {
        ...baseConfig,
        businessProfile: {
          ...DEFAULT_AI_BUSINESS_PROFILE,
          businessName: 'OPSIYS',
          services: [
            {
              id: 'srv-1',
              name: 'AI & Business Automation',
              description: 'AI agents and WhatsApp automation',
              benefits: ['Automate customer replies 24/7'],
              keywords: ['ai', 'automation'],
            },
          ],
        },
      }

      const db = createMockSupabase(stuckQualificationRow)

      const q1 = await processConversationFlow({
        db,
        accountId: '7498de6d-f333-457d-8545-ef34fdd10c54',
        conversationId: '9104af11-8b45-410c-97f4-0d119134956c',
        contactId: '67e7215a-5232-4b39-81ac-5d7dd53d6a21',
        messages: [
          { role: 'assistant', content: 'Thank you, Aidrew! I have a good understanding of your requirements for AI & Business Automation. Would you like to explore our pricing packages or book a consultation call with our team?' },
          { role: 'user', content: 'What is opsiys' },
        ],
        config: tenantConfig,
        contactName: 'Aidrew',
      })

      const q2 = await processConversationFlow({
        db,
        accountId: '7498de6d-f333-457d-8545-ef34fdd10c54',
        conversationId: '9104af11-8b45-410c-97f4-0d119134956c',
        contactId: '67e7215a-5232-4b39-81ac-5d7dd53d6a21',
        messages: [
          { role: 'user', content: 'What is opsiys' },
          { role: 'assistant', content: q1.text },
          { role: 'user', content: 'How are you' },
        ],
        config: tenantConfig,
        contactName: 'Aidrew',
      })

      const q3 = await processConversationFlow({
        db,
        accountId: '7498de6d-f333-457d-8545-ef34fdd10c54',
        conversationId: '9104af11-8b45-410c-97f4-0d119134956c',
        contactId: '67e7215a-5232-4b39-81ac-5d7dd53d6a21',
        messages: [
          { role: 'user', content: 'How are you' },
          { role: 'assistant', content: q2.text },
          { role: 'user', content: 'Do you support custom integrations?' },
        ],
        config: tenantConfig,
        contactName: 'Aidrew',
      })

      expect(genMock).toHaveBeenCalledTimes(3)
      expect(q1.text).toContain('OPSIYS is an AI automation and digital solutions agency')
      expect(q2.text).toContain("I'm doing great")
      expect(q3.text).toContain('Yes, we integrate with popular CRMs')
      for (const reply of [q1.text, q2.text, q3.text]) {
        expect(reply).not.toContain('I have a good understanding of your requirements')
        expect(reply).not.toContain('explore our pricing packages or book a consultation call')
      }
      expect(genMock).toHaveBeenCalledWith(
        expect.objectContaining({
          systemPrompt: expect.stringContaining('ANSWER THE CURRENT QUESTION FIRST'),
        }),
      )
    })

    it('answers the question first and sends the pricing/consultation CTA only once across 3 different questions', async () => {
      const { generateReply } = await import('./generate')
      const genMock = vi.mocked(generateReply)
      genMock.mockReset()
      genMock
        .mockResolvedValueOnce({
          text: 'OPSIYS builds custom WhatsApp AI automation and workflow integrations for growing businesses.',
          handoff: false,
          usage: null,
        })
        .mockResolvedValueOnce({
          text: 'Standard workflows launch in 3 to 5 business days after onboarding.',
          handoff: false,
          usage: null,
        })
        .mockResolvedValueOnce({
          text: 'Yes, our AI agents support English, Hindi, and 40+ other languages.',
          handoff: false,
          usage: null,
        })

      const preWrapUpRow = {
        id: 'qual-wrap-once',
        account_id: 'acct-test',
        contact_id: 'contact-test',
        conversation_id: 'conv-wrap-once',
        state: 'REQUIREMENT_DISCOVERY',
        requested_service: 'AI & Business Automation',
        flow_state: {
          currentFlow: 'service_to_conversion',
          currentStage: 'STAGE_A_UNDERSTAND',
          servicesIdentified: ['AI & Business Automation'],
          selectedService: 'srv-1',
          selectedServiceName: 'AI & Business Automation',
          informationCollected: { requirements: 'Automate support' },
          lastQuestionAsked: 'What tools do you use right now?',
          optionsOffered: [],
          selectedOption: null,
          discoveryQuestionsAsked: 2,
          pricingRequested: false,
          consultationRequested: false,
          benefitsExplained: true,
          pricingDiscussed: false,
          pricingConsultationOfferSent: false,
          pendingBooking: {},
          status: 'in_progress',
        },
        proposed_slots: [],
      }

      const tenantConfig: AiConfig = {
        ...baseConfig,
        businessProfile: {
          ...DEFAULT_AI_BUSINESS_PROFILE,
          businessName: 'OPSIYS',
          services: [
            {
              id: 'srv-1',
              name: 'AI & Business Automation',
              description: 'AI agents and WhatsApp automation',
              benefits: ['Automate customer replies 24/7'],
              keywords: ['ai', 'automation'],
            },
          ],
        },
      }

      const db = createMockSupabase(preWrapUpRow)

      // Question 1: Answers question FIRST, then attaches the pricing/consultation CTA once
      const r1 = await processConversationFlow({
        db,
        accountId: 'acct-test',
        conversationId: 'conv-wrap-once',
        contactId: 'contact-test',
        messages: [{ role: 'user', content: 'What is OPSIYS?' }],
        config: tenantConfig,
        contactName: 'Aidrew',
      })
      expect(r1.text.startsWith('OPSIYS builds custom WhatsApp AI automation')).toBe(true)
      expect(r1.text).toContain('Would you like to explore our pricing packages or book a consultation call with our team?')
      expect(r1.state.pricingConsultationOfferSent).toBe(true)

      // Question 2: Answers directly WITHOUT repeating pricing/consultation CTA
      const r2 = await processConversationFlow({
        db,
        accountId: 'acct-test',
        conversationId: 'conv-wrap-once',
        contactId: 'contact-test',
        messages: [
          { role: 'user', content: 'What is OPSIYS?' },
          { role: 'assistant', content: r1.text },
          { role: 'user', content: 'How long does deployment take?' },
        ],
        config: tenantConfig,
        contactName: 'Aidrew',
      })
      expect(r2.text).toBe('Standard workflows launch in 3 to 5 business days after onboarding.')
      expect(r2.text).not.toContain('explore our pricing packages or book a consultation call')

      // Question 3: Answers directly WITHOUT repeating pricing/consultation CTA
      const r3 = await processConversationFlow({
        db,
        accountId: 'acct-test',
        conversationId: 'conv-wrap-once',
        contactId: 'contact-test',
        messages: [
          { role: 'user', content: 'How long does deployment take?' },
          { role: 'assistant', content: r2.text },
          { role: 'user', content: 'Do you support multiple languages?' },
        ],
        config: tenantConfig,
        contactName: 'Aidrew',
      })
      expect(r3.text).toBe('Yes, our AI agents support English, Hindi, and 40+ other languages.')
      expect(r3.text).not.toContain('explore our pricing packages or book a consultation call')
      expect(genMock).toHaveBeenCalledTimes(3)
    })
  })
})


