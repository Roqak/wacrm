import { beforeEach, describe, expect, it, vi } from 'vitest'

// A tiny chainable stand-in for the service-role client: records every
// query (table, op, patch, filters) and resolves it from `respond`.
interface Query {
  table: string
  op: 'select' | 'update'
  patch?: Record<string, unknown>
  filters: Array<[string, string, unknown]>
}

const h = vi.hoisted(() => ({
  queries: [] as Query[],
  respond: (() => ({ data: null, error: null })) as (q: Query) => {
    data: unknown
    error: unknown
  },
  requireRole: vi.fn(),
  sendCallAction: vi.fn(),
}))

function builder(table: string) {
  let q: Query | null = null
  const run = () => Promise.resolve(h.respond(q!))
  const chain: Record<string, unknown> = {
    select: () => {
      if (!q) {
        q = { table, op: 'select', filters: [] }
        h.queries.push(q)
      }
      return chain
    },
    update: (patch: Record<string, unknown>) => {
      q = { table, op: 'update', patch, filters: [] }
      h.queries.push(q)
      return chain
    },
    eq: (col: string, val: unknown) => (q!.filters.push(['eq', col, val]), chain),
    is: (col: string, val: unknown) => (q!.filters.push(['is', col, val]), chain),
    limit: () => run(),
    maybeSingle: () => run(),
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      run().then(resolve, reject),
  }
  return chain
}

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: vi.fn(() => Response.json({ error: 'auth failed' }, { status: 403 })),
}))
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({ from: (table: string) => builder(table) }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => `plain:${v}` }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendCallAction: h.sendCallAction }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: { send: { limit: 60, windowMs: 60_000 } },
}))

import { POST } from './route'

const CALL = {
  call_id: 'wacid.1',
  account_id: 'acc-1',
  phone_number_id: 'pn-1',
  direction: 'USER_INITIATED',
  status: null,
  answered_by: null as string | null,
}

function request(body: unknown) {
  return new Request('http://localhost/api/whatsapp/calls', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** Default world: the call exists, the claim succeeds, config exists. */
function world(overrides: { call?: Partial<typeof CALL>; claimWins?: boolean } = {}) {
  const call = { ...CALL, ...overrides.call }
  const claimWins = overrides.claimWins ?? true
  h.respond = (q) => {
    if (q.table === 'whatsapp_calls' && q.op === 'select') return { data: call, error: null }
    if (q.table === 'whatsapp_calls' && q.op === 'update') {
      const isClaim = q.filters.some(([op, col]) => op === 'is' && col === 'answered_by')
      if (isClaim) return { data: claimWins ? [{ call_id: call.call_id }] : [], error: null }
      return { data: null, error: null }
    }
    if (q.table === 'whatsapp_config') {
      return { data: [{ phone_number_id: 'pn-1', access_token: 'enc' }], error: null }
    }
    return { data: null, error: null }
  }
}

const claims = () =>
  h.queries.filter(
    (q) => q.op === 'update' && q.patch && 'answered_by' in q.patch && q.patch.answered_by !== null,
  )
const releases = () =>
  h.queries.filter((q) => q.op === 'update' && q.patch?.answered_by === null)

beforeEach(() => {
  h.queries = []
  h.requireRole.mockReset().mockResolvedValue({ accountId: 'acc-1', userId: 'user-1' })
  h.sendCallAction.mockReset().mockResolvedValue(undefined)
  world()
})

describe('/api/whatsapp/calls', () => {
  it('pre_accept claims the call for the caller and hands Meta the SDP answer', async () => {
    const res = await POST(request({ call_id: 'wacid.1', action: 'pre_accept', sdp: 'v=0' }))

    expect(res.status).toBe(200)
    expect(h.requireRole).toHaveBeenCalledWith('agent')
    expect(claims()).toHaveLength(1)
    expect(claims()[0].patch).toMatchObject({ answered_by: 'user-1' })
    // Conditional on nobody else having it and the call still live.
    expect(claims()[0].filters).toEqual(
      expect.arrayContaining([
        ['is', 'answered_by', null],
        ['is', 'status', null],
        ['eq', 'account_id', 'acc-1'],
      ]),
    )
    expect(h.sendCallAction).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'plain:enc',
      callId: 'wacid.1',
      action: 'pre_accept',
      sdp: 'v=0',
    })
  })

  it('409s when a teammate already claimed the call, without calling Meta', async () => {
    world({ claimWins: false })
    const res = await POST(request({ call_id: 'wacid.1', action: 'pre_accept', sdp: 'v=0' }))

    expect(res.status).toBe(409)
    expect(h.sendCallAction).not.toHaveBeenCalled()
  })

  it('releases the claim when Meta rejects the pre_accept', async () => {
    h.sendCallAction.mockRejectedValue(new Error('boom'))
    const res = await POST(request({ call_id: 'wacid.1', action: 'pre_accept', sdp: 'v=0' }))

    expect(res.ok).toBe(false) // proxySafeStatus maps the 502
    expect(releases()).toHaveLength(1)
    expect(releases()[0].filters).toContainEqual(['eq', 'answered_by', 'user-1'])
  })

  it('accept and terminate are only for the agent who claimed the call', async () => {
    world({ call: { answered_by: 'someone-else' } })
    const res = await POST(request({ call_id: 'wacid.1', action: 'terminate' }))

    expect(res.status).toBe(403)
    expect(h.sendCallAction).not.toHaveBeenCalled()

    world({ call: { answered_by: 'user-1' } })
    const ok = await POST(request({ call_id: 'wacid.1', action: 'accept', sdp: 'v=0' }))
    expect(ok.status).toBe(200)
    expect(claims()).toHaveLength(0)
    expect(h.sendCallAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'accept', sdp: 'v=0' }),
    )
  })

  it('404s for a call outside the caller account', async () => {
    h.respond = () => ({ data: null, error: null })
    const res = await POST(request({ call_id: 'wacid.other', action: 'reject' }))

    expect(res.status).toBe(404)
    expect(h.sendCallAction).not.toHaveBeenCalled()
  })

  it('rejects bad input before touching the database', async () => {
    expect((await POST(request({ call_id: 'wacid.1', action: 'explode' }))).status).toBe(400)
    expect((await POST(request({ call_id: 'wacid.1', action: 'accept' }))).status).toBe(400)
    expect(h.queries).toHaveLength(0)
  })

  it('refuses business-initiated calls', async () => {
    world({ call: { direction: 'BUSINESS_INITIATED' } })
    const res = await POST(request({ call_id: 'wacid.1', action: 'reject' }))

    expect(res.status).toBe(400)
    expect(claims()).toHaveLength(0)
  })
})
