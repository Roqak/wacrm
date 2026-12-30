import { describe, it, expect, vi, beforeEach } from 'vitest'

// Shared, hoisted state the module mocks close over. Reset per test.
const h = vi.hoisted(() => ({
  runAutomationsForTrigger: vi.fn(),
  dispatchInboundToFlows: vi.fn(),
  dispatchInboundToAiReply: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
  resolveFlowSubmission: vi.fn(),
  applyMessageStatus: vi.fn(async () => [] as { conversation_id: string }[]),
  recordFlowSubmission: vi.fn(),
  state: {
    // Result the message upsert's .select() resolves to. A genuine insert
    // returns the row; a replayed delivery conflicts and returns [].
    messageUpsertResult: [{ id: 'msg-1' }] as { id: string }[],
    priorCustomerMsgCount: 0,
    /** Row `lookupInternalIdByMetaId` resolves for a `context.id`. */
    replyContextParent: null as { id: string } | null,
    conversation: { id: 'conv-1', unread_count: 0, account_id: 'acc-1' },
    upsertCalls: [] as { row: Record<string, unknown>; options: unknown }[],
    /** whatsapp_calls upsert + update chains (migration 052). */
    callRowUpserts: [] as { row: Record<string, unknown>; options: unknown }[],
    /** Who signed the delivery (see matchWebhookSignature). */
    signer: { env: true, accountIds: new Set<string>() } as {
      env: boolean
      accountIds: Set<string>
    } | null,
    /** Account filter used by the status webhook's broadcast lookup. */
    recipientScopes: [] as { col: string; val: unknown }[],
    callRowUpdates: [] as {
      patch: Record<string, unknown>
      col: string
      val: unknown
    }[],
    rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
    afterCallbacks: [] as (() => Promise<void> | void)[],
    automationStarted: 0,
    automationCompleted: 0,
    /** whatsapp_config.mirror_inbound_media for the matched row (#466). */
    mirrorInboundMedia: true as boolean | undefined,
    /** When true, phone_number_id lookups match no config (drops). */
    configLookupMiss: false,
    /** Objects the inbound-media mirror pushed into chat-media. */
    storageUploads: [] as {
      bucket: string
      path: string
      options: { contentType?: string }
    }[],
    /** Error the next storage upload resolves with, if any. */
    storageUploadError: null as { message: string } | null,
  },
}))

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => {
    h.state.afterCallbacks.push(cb)
  },
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, init }),
  },
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from(table: string) {
      switch (table) {
        case 'whatsapp_config':
          return {
            select: () => ({
              eq: () =>
                Promise.resolve(
                  h.state.configLookupMiss
                    ? { data: [], error: null }
                    : {
                        data: [
                          {
                            account_id: 'acc-1',
                            user_id: 'user-1',
                            access_token: 'enc',
                            mirror_inbound_media: h.state.mirrorInboundMedia,
                          },
                        ],
                        error: null,
                      },
                ),
            }),
          }
        case 'conversations':
          // findOrCreateConversation: select().eq().eq().order().limit()
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  order: () => ({
                    limit: () =>
                      Promise.resolve({
                        data: [h.state.conversation],
                        error: null,
                      }),
                  }),
                }),
              }),
            }),
          }
        case 'broadcast_recipients':
          // flagBroadcastReplyIfAny: select().eq().eq().in().order().limit()
          // status mirror: select().eq(wamid).eq('broadcasts.account_id').maybeSingle()
          return {
            select: () => ({
              eq: () => ({
                eq: (col: string, val: unknown) => ({
                  maybeSingle: () => {
                    h.state.recipientScopes.push({ col, val })
                    return Promise.resolve({ data: null, error: null })
                  },
                  in: () => ({
                    order: () => ({
                      limit: () =>
                        Promise.resolve({ data: [], error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }
        case 'messages':
          return {
            // Two different chains land here, told apart by the count
            // option: the prior-message count (head request) and the
            // reply-context parent lookup.
            select: (_columns: string, options?: { head?: boolean }) =>
              options?.head
                ? // priorCustomerMsgCount: select('id',{count,head}).eq().eq()
                  {
                    eq: () => ({
                      eq: () =>
                        Promise.resolve({
                          count: h.state.priorCustomerMsgCount,
                          error: null,
                        }),
                    }),
                  }
                : // lookupInternalIdByMetaId: select('id').eq().eq().maybeSingle()
                  {
                    eq: () => ({
                      eq: () => ({
                        maybeSingle: () =>
                          Promise.resolve({
                            data: h.state.replyContextParent,
                            error: null,
                          }),
                      }),
                    }),
                  },
            // Idempotent insert: upsert(...).select('id')
            upsert: (row: Record<string, unknown>, options: unknown) => {
              h.state.upsertCalls.push({ row, options })
              return {
                select: () =>
                  Promise.resolve({
                    data: h.state.messageUpsertResult,
                    error: null,
                  }),
              }
            },
          }
        case 'whatsapp_calls':
          return {
            upsert: (row: Record<string, unknown>, options: unknown) => {
              h.state.callRowUpserts.push({ row, options })
              return Promise.resolve({ data: null, error: null })
            },
            update: (patch: Record<string, unknown>) => ({
              eq: (col: string, val: unknown) => {
                h.state.callRowUpdates.push({ patch, col, val })
                return Promise.resolve({ data: null, error: null })
              },
            }),
          }
        case 'whatsapp_webhook_logs':
          // logWebhookEvent inserts; retention prunes with delete().lt().
          return {
            insert: () => Promise.resolve({ data: null, error: null }),
            delete: () => ({
              lt: () => Promise.resolve({ data: null, error: null }),
            }),
          }
        default:
          throw new Error(`unexpected table: ${table}`)
      }
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: null, error: null })
    },
    // Service-role Storage, used by the inbound-media mirror (#466).
    storage: {
      from(bucket: string) {
        return {
          upload: (
            path: string,
            _body: unknown,
            options: { contentType?: string },
          ) => {
            h.state.storageUploads.push({ bucket, path, options })
            return Promise.resolve({ error: h.state.storageUploadError })
          },
          getPublicUrl: (path: string) => ({
            data: { publicUrl: `https://cdn.test/${bucket}/${path}` },
          }),
        }
      },
    },
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-token',
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
}))
vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: vi.fn(async () => ({
    id: 'contact-1',
    name: 'Ada',
    phone: '15551230000',
  })),
  isUniqueViolation: () => false,
}))
vi.mock('@/lib/whatsapp/webhook-signature', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/webhook-signature')>()
  return {
    ...actual,
    // Signed by the deployment's own app unless a test says otherwise.
    matchWebhookSignature: () => h.state.signer,
  }
})
vi.mock('@/lib/whatsapp/template-webhook', () => ({
  isTemplateWebhookField: () => false,
  handleTemplateWebhookChange: vi.fn(),
}))
vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: h.runAutomationsForTrigger,
}))
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: h.dispatchInboundToFlows,
}))
vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: h.dispatchInboundToAiReply,
}))
vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: h.dispatchWebhookEvent,
}))
// first_inbound_message is an atomic claim on conversations.first_inbound_at
// (ported from upstream); the suite drives it off priorCustomerMsgCount.
vi.mock('@/lib/conversations/first-inbound', () => ({
  claimFirstInboundMessage: vi.fn(async () => h.state.priorCustomerMsgCount === 0),
}))

// Account-scoped, forward-only message status sync — unit-tested in
// message-status-sync.test.ts; here only the call is observed.
vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyMessageStatus: h.applyMessageStatus,
}))

vi.mock('@/lib/whatsapp/wa-flows/submission', () => ({
  resolveFlowSubmission: h.resolveFlowSubmission,
  recordFlowSubmission: h.recordFlowSubmission,
}))

import { POST } from './route'
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'

const mockGetMediaUrl = vi.mocked(getMediaUrl)
const mockDownloadMedia = vi.mocked(downloadMedia)

const TEXT_MESSAGE = {
  id: 'wamid.TEST1',
  from: '15551230000',
  timestamp: '1700000000',
  type: 'text',
  text: { body: 'hello' },
}

function inboundRequest(message: Record<string, unknown> = TEXT_MESSAGE) {
  const body = {
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'pn-1' },
              contacts: [{ wa_id: '15551230000', profile: { name: 'Ada' } }],
              messages: [message],
            },
          },
        ],
      },
    ],
  }
  return {
    text: async () => JSON.stringify(body),
    headers: { get: () => 'sha256=stub' },
  } as unknown as Request
}

async function runWebhook(message?: Record<string, unknown>) {
  const res = await POST(inboundRequest(message))
  // Drain the after() callback exactly as the runtime would.
  for (const cb of h.state.afterCallbacks) await cb()
  return res
}

beforeEach(() => {
  vi.clearAllMocks()
  h.state.messageUpsertResult = [{ id: 'msg-1' }]
  h.state.priorCustomerMsgCount = 0
  h.state.replyContextParent = null
  h.state.conversation = { id: 'conv-1', unread_count: 0, account_id: 'acc-1' }
  h.state.upsertCalls = []
  h.state.signer = { env: true, accountIds: new Set<string>() }
  h.state.callRowUpserts = []
  h.state.callRowUpdates = []
  h.state.rpcCalls = []
  h.state.afterCallbacks = []
  h.state.automationStarted = 0
  h.state.automationCompleted = 0
  h.state.mirrorInboundMedia = true
  h.state.configLookupMiss = false
  h.state.storageUploads = []
  h.state.storageUploadError = null
  mockGetMediaUrl.mockResolvedValue({
    url: 'https://lookaside.fbsbx.com/whatsapp/abc',
    mimeType: 'image/jpeg',
    fileSize: 2048,
  })
  mockDownloadMedia.mockResolvedValue({
    buffer: Buffer.alloc(2048),
    contentType: 'image/jpeg',
  })
  h.dispatchInboundToFlows.mockResolvedValue({ consumed: false })
  h.dispatchInboundToAiReply.mockResolvedValue(undefined)
  h.dispatchWebhookEvent.mockResolvedValue(undefined)
  h.runAutomationsForTrigger.mockImplementation(() => {
    h.state.automationStarted++
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        h.state.automationCompleted++
        resolve()
      }, 0)
    })
  })
})

describe('inbound webhook: idempotent insert (#367)', () => {
  it('a genuine first delivery persists once and fans out downstream', async () => {
    await runWebhook()

    // Inserted via upsert with the (conversation_id, message_id) conflict
    // target — not a bare insert.
    expect(h.state.upsertCalls).toHaveLength(1)
    expect(h.state.upsertCalls[0].options).toMatchObject({
      onConflict: 'conversation_id,message_id',
      ignoreDuplicates: true,
    })
    // Downstream side effects ran exactly once.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.dispatchInboundToFlows).toHaveBeenCalledTimes(1)
    expect(h.dispatchWebhookEvent).toHaveBeenCalledTimes(1)
  })

  it('a replayed delivery is a no-op: no unread bump, no fan-out', async () => {
    // Upsert hits the unique index and returns no row.
    h.state.messageUpsertResult = []

    await runWebhook()

    expect(h.state.upsertCalls).toHaveLength(1)
    // None of the downstream side effects fire on a replay.
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
    expect(h.dispatchWebhookEvent).not.toHaveBeenCalled()
  })
})

describe('inbound webhook: atomic unread bump (#369)', () => {
  it('increments unread through the DB-side RPC, not a read-modify-write', async () => {
    await runWebhook()

    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.state.rpcCalls[0]).toMatchObject({
      name: 'bump_conversation_on_inbound',
      args: { p_conversation_id: 'conv-1' },
    })
  })
})

describe('inbound webhook: template quick-reply buttons (#478)', () => {
  // A customer tapping a QUICK_REPLY button on a broadcast template.
  // `context.id` points at the template message we sent — which the
  // broadcast path never wrote to `messages`, so the parent lookup
  // legitimately misses and the reply is stored unquoted.
  const templateButtonTap = {
    id: 'wamid.BTN1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'button',
    button: { text: 'Yes, interested', payload: 'YES_INTERESTED' },
    context: { id: 'wamid.BROADCAST1' },
  }

  it('stores the tap as an interactive reply, not an unsupported message', async () => {
    await runWebhook(templateButtonTap)

    expect(h.state.upsertCalls).toHaveLength(1)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_type: 'interactive',
      content_text: 'Yes, interested',
      interactive_reply_id: 'YES_INTERESTED',
      reply_to_message_id: null,
    })
  })

  it('routes the tap to flows and fires the interactive_reply trigger', async () => {
    await runWebhook(templateButtonTap)

    expect(h.dispatchInboundToFlows).toHaveBeenCalledWith(
      expect.objectContaining({
        message: {
          kind: 'interactive_reply',
          reply_id: 'YES_INTERESTED',
          reply_title: 'Yes, interested',
          meta_message_id: 'wamid.BTN1',
        },
      }),
    )
    const triggers = h.runAutomationsForTrigger.mock.calls.map(
      (call) => (call[0] as { triggerType: string }).triggerType,
    )
    expect(triggers).toContain('interactive_reply')
    // The AI auto-reply must stay out of it — a button tap is not a
    // free-text question.
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('falls back to the label when the template button carries no payload', async () => {
    await runWebhook({
      ...templateButtonTap,
      button: { text: 'Track my order' },
    })

    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_type: 'interactive',
      content_text: 'Track my order',
      interactive_reply_id: 'Track my order',
    })
  })
})

describe('inbound webhook: inbound media is mirrored (#466)', () => {
  const IMAGE_MESSAGE = {
    id: 'wamid.IMG1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'image',
    image: { id: '1234567890123456', mime_type: 'image/jpeg', caption: 'hi' },
  }

  it('stores a durable bucket URL instead of the expiring proxy path', async () => {
    await runWebhook(IMAGE_MESSAGE)

    expect(h.state.storageUploads).toHaveLength(1)
    expect(h.state.storageUploads[0].bucket).toBe('chat-media')
    expect(h.state.storageUploads[0].path).toBe(
      'account-acc-1/inbound/1234567890123456-image-1700000000.jpg',
    )
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url:
        'https://cdn.test/chat-media/account-acc-1/inbound/1234567890123456-image-1700000000.jpg',
      // Meta's MIME type used to be discarded outright (`void mediaType`).
      media_type: 'image/jpeg',
    })
  })

  it('falls back to the proxy URL when the upload is refused', async () => {
    h.state.storageUploadError = { message: 'mime type not supported' }

    await runWebhook(IMAGE_MESSAGE)

    // The message still lands, and it still lands with a usable URL —
    // the mirror failing must never cost us the message.
    expect(h.state.upsertCalls).toHaveLength(1)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
      media_type: 'image/jpeg',
    })
  })

  it('falls back to the proxy URL when the download from Meta throws', async () => {
    mockDownloadMedia.mockRejectedValueOnce(new Error('Media download failed: 404'))

    await runWebhook(IMAGE_MESSAGE)

    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
    })
  })

  it('skips media larger than the bucket accepts, without downloading it', async () => {
    mockGetMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/big',
      mimeType: 'application/pdf',
      fileSize: 40 * 1024 * 1024,
    })

    await runWebhook({
      id: 'wamid.DOC1',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'document',
      document: {
        id: '999',
        mime_type: 'application/pdf',
        filename: 'huge.pdf',
      },
    })

    expect(mockDownloadMedia).not.toHaveBeenCalled()
    expect(h.state.storageUploads).toHaveLength(0)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/999',
      media_type: 'application/pdf',
    })
  })

  it("names the object after a document's own filename", async () => {
    mockGetMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/doc',
      mimeType: 'application/pdf',
      fileSize: 4096,
    })
    mockDownloadMedia.mockResolvedValue({
      buffer: Buffer.alloc(4096),
      contentType: 'application/pdf',
    })

    await runWebhook({
      id: 'wamid.DOC2',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'document',
      document: {
        id: '1234567890123456',
        mime_type: 'application/pdf',
        filename: 'invoice.pdf',
        caption: 'have a look',
      },
    })

    expect(h.state.storageUploads[0].path).toBe(
      'account-acc-1/inbound/1234567890123456-invoice.pdf',
    )
  })

  it('does not mirror when the account has opted out', async () => {
    h.state.mirrorInboundMedia = false

    await runWebhook(IMAGE_MESSAGE)

    expect(mockDownloadMedia).not.toHaveBeenCalled()
    expect(h.state.storageUploads).toHaveLength(0)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
      // Still recorded — the MIME type costs nothing and makes the
      // download name right even for proxied media.
      media_type: 'image/jpeg',
    })
  })

  it('mirrors when the column is absent, e.g. a row read before migration 039', async () => {
    h.state.mirrorInboundMedia = undefined

    await runWebhook(IMAGE_MESSAGE)

    expect(h.state.storageUploads).toHaveLength(1)
  })

  it('leaves text messages alone', async () => {
    await runWebhook()

    expect(mockGetMediaUrl).not.toHaveBeenCalled()
    expect(h.state.storageUploads).toHaveLength(0)
    expect(h.state.upsertCalls[0].row).toMatchObject({ media_type: null })
  })
})

describe('inbound webhook: after() awaits automations (#368)', () => {
  it('every triggered automation settles before the after() callback resolves', async () => {
    await runWebhook()

    // first_inbound_message + new_message_received + keyword_match.
    expect(h.state.automationStarted).toBe(3)
    // If the dispatches were fire-and-forget, completed would still be 0
    // here — the callback would have resolved before the timers fired.
    expect(h.state.automationCompleted).toBe(3)
  })
})

describe('inbound webhook: WhatsApp Form submissions (nfm_reply)', () => {
  const FORM_REPLY = {
    id: 'wamid.FORM1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'interactive',
    context: { id: 'wamid.SENT' },
    interactive: {
      type: 'nfm_reply',
      nfm_reply: {
        name: 'flow',
        body: 'Sent',
        response_json: '{"flow_token":"wacrm_t","email":"ada@example.com"}',
      },
    },
  }
  const RESOLVED = {
    token: null,
    flowToken: 'wacrm_t',
    flowId: 'form-1',
    metaFlowId: 'meta-1',
    flowName: 'Sign up',
    fields: { email: 'ada@example.com' },
    fieldMappings: [],
    flowRunId: 'run-1',
    summary: 'Form submitted: Sign up — Email: ada@example.com',
    messageFlowResponse: {
      flow_id: 'form-1',
      meta_flow_id: 'meta-1',
      flow_name: 'Sign up',
      response: { email: 'ada@example.com' },
    },
  }

  beforeEach(() => {
    h.resolveFlowSubmission.mockResolvedValue(RESOLVED)
    h.recordFlowSubmission.mockResolvedValue({ responseId: 'resp-1', mapped: [] })
  })

  it('stores the summary + fields on the message and records the submission once', async () => {
    await runWebhook(FORM_REPLY)

    expect(h.resolveFlowSubmission).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'acc-1',
      conversationId: 'conv-1',
      responseJson: FORM_REPLY.interactive.nfm_reply.response_json,
      contextWamid: 'wamid.SENT',
    })
    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_type: 'interactive',
      content_text: RESOLVED.summary,
      flow_response: RESOLVED.messageFlowResponse,
      interactive_reply_id: null,
    })
    expect(h.recordFlowSubmission).toHaveBeenCalledTimes(1)
    expect(h.recordFlowSubmission.mock.calls[0][1]).toMatchObject({
      accountId: 'acc-1',
      contactId: 'contact-1',
      messageId: 'msg-1',
      waMessageId: 'wamid.FORM1',
    })
  })

  it('hands the chatbot a form_reply and fires form_submitted (not keyword_match, not AI)', async () => {
    await runWebhook(FORM_REPLY)

    expect(h.dispatchInboundToFlows.mock.calls[0][0].message).toEqual({
      kind: 'form_reply',
      flow_token: 'wacrm_t',
      flow_run_id: 'run-1',
      meta_flow_id: 'meta-1',
      fields: { email: 'ada@example.com' },
      meta_message_id: 'wamid.FORM1',
    })
    const triggers = h.runAutomationsForTrigger.mock.calls.map((c) => c[0].triggerType)
    expect(triggers).toContain('form_submitted')
    expect(triggers).not.toContain('keyword_match')
    const formCall = h.runAutomationsForTrigger.mock.calls.find(
      (c) => c[0].triggerType === 'form_submitted',
    )![0]
    expect(formCall.context).toMatchObject({
      flow_id: 'form-1',
      vars: { email: 'ada@example.com' },
    })
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
    const events = h.dispatchWebhookEvent.mock.calls.map((c) => c[2])
    expect(events).toEqual(['message.received', 'form.submitted'])
  })

  it('a replayed submission records nothing', async () => {
    h.state.messageUpsertResult = []
    await runWebhook(FORM_REPLY)
    expect(h.recordFlowSubmission).not.toHaveBeenCalled()
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
  })
})

// ============================================================
// WhatsApp calls (migration 052)
// ============================================================

const CALL_ID = 'wacid.C1'

function callsRequest(value: Record<string, unknown>) {
  const body = {
    entry: [
      {
        changes: [{ field: 'calls', value }],
      },
    ],
  }
  return {
    text: async () => JSON.stringify(body),
    headers: { get: () => 'sha256=stub' },
  } as unknown as Request
}

async function runCallsWebhook(value: Record<string, unknown>) {
  const res = await POST(callsRequest(value))
  for (const cb of h.state.afterCallbacks) await cb()
  return res
}

const CALL_VALUE_BASE = {
  metadata: { phone_number_id: 'pn-1' },
  contacts: [{ wa_id: '15551230000', profile: { name: 'Ada' } }],
}

describe('inbound webhook: WhatsApp calls (migration 052)', () => {
  it('a connect event records the call row and projects no message', async () => {
    await runCallsWebhook({
      ...CALL_VALUE_BASE,
      calls: [
        {
          id: CALL_ID,
          event: 'connect',
          from: '15551230000',
          to: '16315553601',
          timestamp: '1700000000',
          session: { sdp_type: 'offer', sdp: '<<SDP>>' },
        },
      ],
    })

    // Canonical row written, contact + conversation resolved.
    expect(h.state.callRowUpserts).toHaveLength(1)
    expect(h.state.callRowUpserts[0].options).toMatchObject({
      onConflict: 'call_id',
    })
    expect(h.state.callRowUpserts[0].row).toMatchObject({
      account_id: 'acc-1',
      call_id: CALL_ID,
      direction: 'USER_INITIATED',
      contact_id: 'contact-1',
      conversation_id: 'conv-1',
      status: null,
      duration_seconds: null,
      // The offer the answering browser feeds to WebRTC (migration 053).
      sdp_offer: '<<SDP>>',
    })

    // The timeline projection waits for terminate.
    expect(h.state.upsertCalls).toHaveLength(0)
    expect(h.state.rpcCalls).toHaveLength(0)
  })

  it('a terminate event finalizes the call and projects a timeline message', async () => {
    await runCallsWebhook({
      ...CALL_VALUE_BASE,
      calls: [
        {
          id: CALL_ID,
          event: 'terminate',
          direction: 'USER_INITIATED',
          from: '15551230000',
          to: '16315553601',
          timestamp: '1700000060',
          status: ['Failed', 'Completed'],
          start_time: '1700000000',
          end_time: '1700000060',
          duration: 60,
        },
      ],
    })

    // Final status = LAST element of the status history array.
    expect(h.state.callRowUpserts).toHaveLength(1)
    expect(h.state.callRowUpserts[0].row).toMatchObject({
      call_id: CALL_ID,
      direction: 'USER_INITIATED',
      status: 'Completed',
      duration_seconds: 60,
      start_time: '2023-11-14T22:13:20.000Z',
      end_time: '2023-11-14T22:14:20.000Z',
    })
    // Terminate must not wipe the stored connect offer.
    expect(h.state.callRowUpserts[0].row).not.toHaveProperty('sdp_offer')

    // Projection message keyed by the call id, summarised.
    expect(h.state.upsertCalls).toHaveLength(1)
    expect(h.state.upsertCalls[0].options).toMatchObject({
      onConflict: 'conversation_id,message_id',
      ignoreDuplicates: true,
    })
    expect(h.state.upsertCalls[0].row).toMatchObject({
      conversation_id: 'conv-1',
      sender_type: 'customer',
      content_type: 'call',
      content_text: 'Call (1:00)',
      message_id: CALL_ID,
    })

    // Customer activity: unread bump + re-open, like an inbound message.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.state.rpcCalls[0]).toMatchObject({
      name: 'bump_conversation_on_inbound',
      args: {
        p_conversation_id: 'conv-1',
        p_last_message_text: 'Call (1:00)',
      },
    })

    // Public webhook fan-out.
    const endedCalls = h.dispatchWebhookEvent.mock.calls.filter(
      (c) => c[2] === 'call.ended',
    )
    expect(endedCalls).toHaveLength(1)
    expect(endedCalls[0][3]).toMatchObject({
      whatsapp_call_id: CALL_ID,
      direction: 'USER_INITIATED',
      status: 'Completed',
      duration_seconds: 60,
      conversation_id: 'conv-1',
      contact_id: 'contact-1',
    })
  })

  it('a missed user-initiated call summarises as Missed call without a bump-less business send', async () => {
    await runCallsWebhook({
      ...CALL_VALUE_BASE,
      calls: [
        {
          id: CALL_ID,
          event: 'terminate',
          from: '15551230000',
          to: '16315553601',
          timestamp: '1700000030',
          status: ['Failed'],
        },
      ],
    })

    expect(h.state.upsertCalls[0].row).toMatchObject({
      sender_type: 'customer',
      content_type: 'call',
      content_text: 'Missed call',
    })
    expect(h.state.callRowUpserts[0].row).toMatchObject({ status: 'Failed' })
  })

  it('a business-initiated call projects as an agent row and skips the unread bump', async () => {
    await runCallsWebhook({
      ...CALL_VALUE_BASE,
      calls: [
        {
          id: CALL_ID,
          event: 'terminate',
          direction: 'BUSINESS_INITIATED',
          to: '15551230000',
          timestamp: '1700000060',
          status: 'Completed',
          duration: 120,
        },
      ],
    })

    expect(h.state.upsertCalls[0].row).toMatchObject({
      sender_type: 'agent',
      content_type: 'call',
      content_text: 'Call (2:00)',
    })
    expect(h.state.rpcCalls).toHaveLength(0)
  })

  it('a replayed terminate projection does not bump or fan out again', async () => {
    h.state.messageUpsertResult = []
    await runCallsWebhook({
      ...CALL_VALUE_BASE,
      calls: [
        {
          id: CALL_ID,
          event: 'terminate',
          direction: 'USER_INITIATED',
          timestamp: '1700000060',
          status: 'Completed',
          duration: 60,
        },
      ],
    })

    expect(h.state.rpcCalls).toHaveLength(0)
    const endedCalls = h.dispatchWebhookEvent.mock.calls.filter(
      (c) => c[2] === 'call.ended',
    )
    expect(endedCalls).toHaveLength(0)
  })

  it('call status webhooks update the call row and never touch the message ladder', async () => {
    await runCallsWebhook({
      metadata: { phone_number_id: 'pn-1' },
      statuses: [
        {
          id: CALL_ID,
          type: 'call',
          status: 'RINGING',
          timestamp: '1700000010',
          recipient_id: '15551230000',
        },
      ],
    })

    expect(h.state.callRowUpdates).toHaveLength(1)
    expect(h.state.callRowUpdates[0]).toMatchObject({
      patch: { status: 'RINGING' },
      col: 'call_id',
      val: CALL_ID,
    })
  })

  it('calls for an unknown phone number drop with a log', async () => {
    h.state.configLookupMiss = true
    await runCallsWebhook({
      metadata: { phone_number_id: 'unknown-pn' },
      contacts: [{ wa_id: '15551230000' }],
      calls: [
        { id: CALL_ID, event: 'connect', timestamp: '1700000000' },
      ],
    })

    expect(h.state.callRowUpserts).toHaveLength(0)
  })
})

describe('message status webhooks: account-scoped (ported GHSA fix)', () => {
  it('resolves the account from the delivering number and syncs only within it', async () => {
    h.applyMessageStatus.mockClear()
    h.state.recipientScopes = []
    const body = {
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: 'pn-1', display_phone_number: '1' },
                statuses: [
                  {
                    id: 'wamid.status-1',
                    status: 'read',
                    timestamp: '1700000000',
                    recipient_id: '15551230000',
                  },
                ],
              },
            },
          ],
        },
      ],
    }
    await POST({
      text: async () => JSON.stringify(body),
      headers: { get: () => 'sha256=stub' },
    } as unknown as Request)
    for (const cb of h.state.afterCallbacks) await cb()

    expect(h.state.recipientScopes).toEqual([{ col: 'broadcasts.account_id', val: 'acc-1' }])
    expect(h.applyMessageStatus).toHaveBeenCalledTimes(1)
    expect(h.applyMessageStatus).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      expect.objectContaining({ wamid: 'wamid.status-1', status: 'read' }),
    )
  })
})

describe('webhook signer binding (multi-business)', () => {
  it("drops a delivery signed only by ANOTHER account's app secret", async () => {
    // acc-1 owns pn-1 (config mock); the signature matched acc-evil's secret.
    h.state.signer = { env: false, accountIds: new Set(['acc-evil']) }
    await runWebhook(TEXT_MESSAGE)
    expect(h.state.upsertCalls).toHaveLength(0)
    expect(h.state.rpcCalls).toHaveLength(0)
  })

  it("accepts a delivery signed by the owning account's own app secret", async () => {
    h.state.signer = { env: false, accountIds: new Set(['acc-1']) }
    await runWebhook(TEXT_MESSAGE)
    expect(h.state.upsertCalls).toHaveLength(1)
  })

  it('rejects an unsigned / unverifiable delivery with 401', async () => {
    h.state.signer = null
    const res = (await POST(
      callsRequest({ metadata: { phone_number_id: 'pn-1' }, calls: [] }),
    )) as unknown as { init?: { status?: number } }
    expect(res.init?.status).toBe(401)
    expect(h.state.afterCallbacks).toHaveLength(0)
  })
})
