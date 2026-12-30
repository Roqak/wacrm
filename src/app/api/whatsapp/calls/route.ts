import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { decrypt } from '@/lib/whatsapp/encryption'
import { sendCallAction, type CallAction } from '@/lib/whatsapp/meta-api'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { proxySafeStatus } from '@/lib/http/proxy-safe-status'

// ============================================================
// Answer / decline / hang up a WhatsApp call from the browser
// (migration 053).
//
// The browser owns the media: it builds an RTCPeerConnection from the
// customer's SDP offer (stored by the webhook on Call Connect) and posts
// its SDP answer here. This route owns the two things the browser can't
// be trusted with — the account's Meta access token, and deciding which
// agent gets the call:
//
//   pre_accept  CLAIMS the call (answered_by = caller, conditional on
//               nobody having claimed it and the call not having ended)
//               and hands Meta the SDP answer. A failed Meta call
//               releases the claim so a teammate can still pick up.
//   accept      the claimant picks up (same SDP answer).
//   reject      claims a still-ringing call and declines it.
//   terminate   the claimant hangs up.
//
// The claim UPDATE also reaches every other ringing tab over realtime,
// which is how they stop ringing. The call row's final status still
// comes from Meta's terminate webhook, never from here.
// ============================================================

const ACTIONS: readonly CallAction[] = ['pre_accept', 'accept', 'reject', 'terminate']

// An SDP blob is a few KB; anything far bigger is not a real answer.
const MAX_SDP_LENGTH = 64_000

interface CallRow {
  call_id: string
  account_id: string
  phone_number_id: string | null
  direction: string
  status: string | null
  answered_by: string | null
}

export async function POST(request: Request) {
  try {
    // Same bar as sending a message: talking to the customer is an
    // agent action, and viewers cannot pick up.
    const { accountId, userId } = await requireRole('agent')

    const limit = checkRateLimit(`call:${userId}`, RATE_LIMITS.send)
    if (!limit.success) return rateLimitResponse(limit)

    let body: { call_id?: unknown; action?: unknown; sdp?: unknown }
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
    }
    const callId = typeof body.call_id === 'string' ? body.call_id : ''
    const action = ACTIONS.find((a) => a === body.action)
    const sdp = typeof body.sdp === 'string' ? body.sdp : undefined
    if (!callId || !action) {
      return NextResponse.json(
        { error: 'call_id and a valid action are required' },
        { status: 400 },
      )
    }
    if ((action === 'pre_accept' || action === 'accept') && !sdp) {
      return NextResponse.json({ error: 'sdp is required' }, { status: 400 })
    }
    if (sdp && sdp.length > MAX_SDP_LENGTH) {
      return NextResponse.json({ error: 'sdp is too large' }, { status: 400 })
    }

    const db = supabaseAdmin()
    const { data: call, error: callError } = await db
      .from('whatsapp_calls')
      .select('call_id, account_id, phone_number_id, direction, status, answered_by')
      .eq('call_id', callId)
      .eq('account_id', accountId)
      .maybeSingle<CallRow>()
    if (callError) throw callError
    if (!call) {
      return NextResponse.json({ error: 'Call not found' }, { status: 404 })
    }
    if (call.direction !== 'USER_INITIATED') {
      return NextResponse.json(
        { error: 'Only incoming calls can be answered here' },
        { status: 400 },
      )
    }

    // Claim (pre_accept / reject) or check ownership (accept / terminate).
    const claiming = action === 'pre_accept' || action === 'reject'
    if (claiming) {
      const { data: claimed, error: claimError } = await db
        .from('whatsapp_calls')
        .update({
          answered_by: userId,
          answered_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('call_id', callId)
        .eq('account_id', accountId)
        .is('answered_by', null)
        .is('status', null)
        .select('call_id')
      if (claimError) throw claimError
      if (!claimed || claimed.length === 0) {
        return NextResponse.json(
          { error: 'This call was already answered by a teammate or has ended' },
          { status: 409 },
        )
      }
    } else if (call.answered_by !== userId) {
      return NextResponse.json(
        { error: 'You are not on this call' },
        { status: 403 },
      )
    }

    const releaseClaim = async () => {
      if (!claiming) return
      const { error } = await db
        .from('whatsapp_calls')
        .update({ answered_by: null, answered_at: null })
        .eq('call_id', callId)
        .eq('answered_by', userId)
      if (error) console.error('[whatsapp/calls] claim release failed:', error)
    }

    // The account's config for the number the call rang. Scoped by
    // phone_number_id as well so a multi-number account answers through
    // the right number.
    let configQuery = db
      .from('whatsapp_config')
      .select('phone_number_id, access_token')
      .eq('account_id', accountId)
    if (call.phone_number_id) {
      configQuery = configQuery.eq('phone_number_id', call.phone_number_id)
    }
    const { data: configs, error: configError } = await configQuery.limit(1)
    const config = configs?.[0]
    if (configError || !config) {
      await releaseClaim()
      return NextResponse.json({ error: 'WhatsApp not configured.' }, { status: 400 })
    }

    try {
      await sendCallAction({
        phoneNumberId: config.phone_number_id,
        accessToken: decrypt(config.access_token),
        callId,
        action,
        sdp,
      })
    } catch (err) {
      await releaseClaim()
      const message = err instanceof Error ? err.message : 'Unknown Meta API error'
      console.error(`[whatsapp/calls] Meta ${action} failed:`, message)
      return NextResponse.json(
        { error: `Meta API error: ${message}` },
        { status: proxySafeStatus(502) },
      )
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Error in WhatsApp calls POST:', error)
    return toErrorResponse(error)
  }
}
