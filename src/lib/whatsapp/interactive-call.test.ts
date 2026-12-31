import { afterEach, describe, expect, it, vi } from 'vitest'

import { interactivePayloadPreviewText, validateInteractivePayload } from './interactive'
import { sendInteractiveCall } from './meta-api'

describe('call button payload', () => {
  it('accepts a body with optional label and expiry', () => {
    expect(validateInteractivePayload({ kind: 'call', body: 'Call us' })).toEqual({ ok: true })
    expect(
      validateInteractivePayload({ kind: 'call', body: 'Call us', display_text: 'Call now', ttl_minutes: 60 }),
    ).toEqual({ ok: true })
  })

  it('rejects a header/footer, a long or blank label, and an out-of-range expiry', () => {
    const bad = [
      { kind: 'call', body: 'x', header: 'H' },
      { kind: 'call', body: 'x', footer: 'F' },
      { kind: 'call', body: 'x', display_text: 'a'.repeat(21) },
      { kind: 'call', body: 'x', display_text: '  ' },
      { kind: 'call', body: 'x', ttl_minutes: 0 },
      { kind: 'call', body: 'x', ttl_minutes: 43_201 },
      { kind: 'call', body: 'x', ttl_minutes: 1.5 },
      { kind: 'call', body: '' },
    ]
    for (const p of bad) expect(validateInteractivePayload(p).ok).toBe(false)
  })

  it('previews as the body, or a label when empty', () => {
    expect(interactivePayloadPreviewText({ kind: 'call', body: 'Ring us' })).toBe('Ring us')
    expect(interactivePayloadPreviewText({ kind: 'call', body: ' ' })).toBe('[call button]')
  })
})

describe('sendInteractiveCall', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('posts a voice_call interactive message in the shape Meta documents', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await sendInteractiveCall({
      phoneNumberId: 'PN',
      accessToken: 'tok',
      to: '2348000000000',
      bodyText: 'Tap to call us',
      displayText: 'Call us',
      ttlMinutes: 60,
    })

    expect(res.messageId).toBe('wamid.1')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\/PN\/messages$/)
    expect(JSON.parse(init.body as string)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '2348000000000',
      type: 'interactive',
      interactive: {
        type: 'voice_call',
        body: { text: 'Tap to call us' },
        action: { name: 'voice_call', parameters: { display_text: 'Call us', ttl_minutes: 60 } },
      },
    })
  })

  it('omits parameters entirely when using Meta defaults', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ messages: [{ id: 'wamid.2' }] }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await sendInteractiveCall({ phoneNumberId: 'PN', accessToken: 't', to: '1', bodyText: 'Hi' })
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
    expect(body.interactive.action).toEqual({ name: 'voice_call' })
  })

  it('refuses a label over 20 characters before calling Meta', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      sendInteractiveCall({ phoneNumberId: 'PN', accessToken: 't', to: '1', bodyText: 'Hi', displayText: 'x'.repeat(21) }),
    ).rejects.toThrow(/1-20/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
