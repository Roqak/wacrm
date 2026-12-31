import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import {
  metaErrorCode,
  sendMessageToConversation,
  sendParamsFromStored,
  SendMessageError,
} from '@/lib/whatsapp/send-message'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { proxySafeStatus } from '@/lib/http/proxy-safe-status'

/**
 * POST /api/whatsapp/messages/[id]/retry
 *
 * Re-sends a failed outbound message from its stored `send_request`
 * (migration 066). On success the new message lands at the bottom of
 * the thread (realtime INSERT) and the failed row is deleted, so the
 * thread shows the message once. On failure the row goes back to
 * `failed` with the new reason.
 *
 * Message UPDATE/DELETE is server-only (migration 059), so the claim,
 * revert and delete use the service role — but only after the caller's
 * own RLS-scoped read proved they can see the message, and every write
 * is pinned to that row id.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    // Same gate as /api/whatsapp/send: a retry sends to the customer.
    const { supabase, accountId, userId } = await requireRole('agent')

    // Shares the send budget — a retry is a send.
    const limit = checkRateLimit(`send:${userId}`, RATE_LIMITS.send)
    if (!limit.success) return rateLimitResponse(limit)

    const { id } = await params

    const { data: row, error: readErr } = await supabase
      .from('messages')
      .select(
        'id, conversation_id, sender_type, status, send_request, conversation:conversations!inner(account_id)',
      )
      .eq('id', id)
      .maybeSingle()

    const conversation = row?.conversation as
      | { account_id: string }
      | { account_id: string }[]
      | null
      | undefined
    const rowAccountId = Array.isArray(conversation)
      ? conversation[0]?.account_id
      : conversation?.account_id

    // Hidden, missing, or in another business than the active one: the
    // send core works on the active business, so treat all as not found.
    if (readErr || !row || rowAccountId !== accountId) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 })
    }
    if (row.sender_type !== 'agent' || row.status !== 'failed') {
      return NextResponse.json(
        { error: 'Only failed messages you sent can be retried' },
        { status: 409 },
      )
    }
    const stored = sendParamsFromStored(row.send_request)
    if (!stored) {
      return NextResponse.json(
        {
          error:
            'This message was sent before retry was available. Send it again from the composer.',
        },
        { status: 422 },
      )
    }

    const admin = supabaseAdmin()

    // Claim it: failed → sending, only if still failed. Two clicks (or two
    // teammates) can't both re-send it.
    const { data: claimed, error: claimErr } = await admin
      .from('messages')
      .update({ status: 'sending' })
      .eq('id', row.id)
      .eq('status', 'failed')
      .select('id')
    if (claimErr) throw claimErr
    if (!claimed || claimed.length === 0) {
      return NextResponse.json(
        { error: 'This message is already being retried' },
        { status: 409 },
      )
    }

    try {
      const result = await sendMessageToConversation(supabase, accountId, {
        ...stored,
        conversationId: row.conversation_id as string,
        senderId: userId,
        // The failed row already exists; a failed retry updates it below
        // rather than adding a second one.
        persistFailure: false,
      })

      const { error: deleteErr } = await admin
        .from('messages')
        .delete()
        .eq('id', row.id)
      if (deleteErr) {
        // The resend went out; a leftover failed copy is cosmetic.
        console.error('[retry] could not remove the failed copy:', deleteErr.message)
      }

      return NextResponse.json({
        success: true,
        retried_message_id: row.id,
        message_id: result.messageId,
        whatsapp_message_id: result.whatsappMessageId,
      })
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unknown error while retrying'
      const { error: revertErr } = await admin
        .from('messages')
        .update({
          status: 'failed',
          error_code: metaErrorCode(message),
          error_title: message.slice(0, 1000),
          error_details: null,
        })
        .eq('id', row.id)
      if (revertErr) {
        console.error('[retry] could not mark the message failed again:', revertErr.message)
      }
      if (err instanceof SendMessageError) {
        return NextResponse.json(
          { error: err.message },
          { status: proxySafeStatus(err.status) },
        )
      }
      throw err
    }
  } catch (error) {
    console.error('Error in message retry POST:', error)
    return toErrorResponse(error)
  }
}
