import { beforeEach, describe, expect, it, vi } from 'vitest'

// The failed row the caller's RLS-scoped read returns (null = hidden).
let visibleRow: Record<string, unknown> | null = null
// What the service-role claim (failed → sending) matches.
let claimMatches = true
// Service-role writes, in order.
const adminWrites: Array<{ op: string; values?: unknown; filters: unknown[] }> = []

const sendMessageToConversation = vi.hoisted(() => vi.fn())

vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(async () => ({
    supabase: {
      from: () => {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: () => b,
          maybeSingle: async () => ({ data: visibleRow, error: null }),
        }
        return b
      },
    },
    accountId: 'acct-1',
    userId: 'user-1',
  })),
  toErrorResponse: (err: unknown) =>
    new Response(JSON.stringify({ error: String(err) }), { status: 500 }),
}))

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => {
      let op = ''
      let values: unknown
      const filters: unknown[] = []
      const record = () => adminWrites.push({ op, values, filters })
      const b: Record<string, unknown> = {
        update: (v: unknown) => ((op = 'update'), (values = v), b),
        delete: () => ((op = 'delete'), b),
        eq: (col: string, val: unknown) => (filters.push([col, val]), b),
        select: async () => {
          record()
          return { data: claimMatches ? [{ id: 'msg-1' }] : [], error: null }
        },
        then: (resolve: (r: { error: null }) => unknown) => {
          record()
          return resolve({ error: null })
        },
      }
      return b
    },
  }),
}))

vi.mock('@/lib/whatsapp/send-message', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendMessageToConversation,
}))

import { POST } from './route'
import { SendMessageError } from '@/lib/whatsapp/send-message'

const STORED = {
  messageType: 'template',
  contentText: null,
  mediaUrl: null,
  filename: null,
  templateName: 'order_update',
  templateLanguage: 'en',
  templateParams: ['A123'],
  templateMessageParams: { body: ['A123'] },
  interactivePayload: null,
  replyToMessageId: null,
}

function failedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg-1',
    conversation_id: 'cv-1',
    sender_type: 'agent',
    status: 'failed',
    send_request: STORED,
    conversation: { account_id: 'acct-1' },
    ...overrides,
  }
}

const call = () =>
  POST(new Request('http://x/api/whatsapp/messages/msg-1/retry', { method: 'POST' }), {
    params: Promise.resolve({ id: 'msg-1' }),
  })

beforeEach(() => {
  visibleRow = failedRow()
  claimMatches = true
  adminWrites.length = 0
  sendMessageToConversation.mockReset()
})

describe('POST /api/whatsapp/messages/[id]/retry', () => {
  it('re-sends from the stored request, then deletes the failed copy', async () => {
    sendMessageToConversation.mockResolvedValue({
      messageId: 'msg-2',
      whatsappMessageId: 'wamid.2',
    })
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ message_id: 'msg-2', retried_message_id: 'msg-1' })

    expect(sendMessageToConversation).toHaveBeenCalledWith(expect.anything(), 'acct-1', {
      ...STORED,
      templateMessageParams: { body: ['A123'] },
      conversationId: 'cv-1',
      senderId: 'user-1',
      persistFailure: false,
    })
    expect(adminWrites.map((w) => w.op)).toEqual(['update', 'delete'])
    // The claim only matches a row that is still failed.
    expect(adminWrites[0].filters).toContainEqual(['status', 'failed'])
    expect(adminWrites[1].filters).toEqual([['id', 'msg-1']])
  })

  it('marks it failed again with the new reason when the resend fails', async () => {
    sendMessageToConversation.mockRejectedValue(
      new SendMessageError('meta_error', 'Meta API error: Blocked (code 131049)', 502),
    )
    const res = await call()
    // 502 is mapped by proxySafeStatus so a proxy can't swap in its own page.
    expect(res.status).toBe(422)
    expect(adminWrites.map((w) => w.op)).toEqual(['update', 'update'])
    expect(adminWrites[1].values).toMatchObject({ status: 'failed', error_code: 131049 })
  })

  it('refuses a second concurrent retry', async () => {
    claimMatches = false
    const res = await call()
    expect(res.status).toBe(409)
    expect(sendMessageToConversation).not.toHaveBeenCalled()
  })

  it('404s a message the caller cannot see or from another business', async () => {
    visibleRow = null
    expect((await call()).status).toBe(404)
    visibleRow = failedRow({ conversation: { account_id: 'acct-2' } })
    expect((await call()).status).toBe(404)
    expect(sendMessageToConversation).not.toHaveBeenCalled()
  })

  it('only retries failed agent messages', async () => {
    visibleRow = failedRow({ status: 'delivered' })
    expect((await call()).status).toBe(409)
    visibleRow = failedRow({ sender_type: 'customer' })
    expect((await call()).status).toBe(409)
    expect(adminWrites).toHaveLength(0)
  })

  it('explains that messages from before retry existed cannot be retried', async () => {
    visibleRow = failedRow({ send_request: null })
    const res = await call()
    expect(res.status).toBe(422)
    expect(adminWrites).toHaveLength(0)
  })
})
