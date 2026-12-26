import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildConversationContext } from './context'

/** Minimal fake matching the query chain in buildConversationContext:
 *  from().select().eq().eq().neq().order().limit() → { data, error }. */
function fakeDb(rows: unknown[], capturedNeq?: Array<[string, unknown]>): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    neq: (col: string, val: unknown) => {
      capturedNeq?.push([col, val])
      return chain
    },
    order: () => chain,
    limit: () => Promise.resolve({ data: rows, error: null }),
  }
  return chain as unknown as SupabaseClient
}

describe('buildConversationContext', () => {
  it('maps sender_type to role and returns chronological order', async () => {
    // DB returns newest-first (created_at DESC); the fn reverses it.
    const rows = [
      { sender_type: 'customer', content_text: 'third' },
      { sender_type: 'agent', content_text: 'second' },
      { sender_type: 'customer', content_text: 'first' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ])
  })

  it('treats bot messages as assistant', async () => {
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'bot', content_text: 'auto reply' }]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'assistant', content: 'auto reply' }])
  })

  it('drops empty / whitespace-only messages', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: '   ' },
        { sender_type: 'customer', content_text: null },
        { sender_type: 'customer', content_text: 'real' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'real' }])
  })

  it('excludes failed sends from AI chat history via SQL neq and row filtering', async () => {
    const neqCalls: Array<[string, unknown]> = []
    const out = await buildConversationContext(
      fakeDb(
        [
          { sender_type: 'bot', content_text: 'Failed bot reply', status: 'failed' },
          { sender_type: 'agent', content_text: 'Failed agent reply', status: 'failed' },
          { sender_type: 'bot', content_text: 'Sent bot reply', status: 'sent' },
          { sender_type: 'customer', content_text: 'hi', status: 'delivered' },
        ],
        neqCalls,
      ),
      'conv-1',
    )
    expect(neqCalls).toEqual([['status', 'failed']])
    expect(out).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Sent bot reply' },
    ])
  })
})
