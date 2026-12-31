import { NextResponse, after } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption'
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import { mirrorInboundMedia } from '@/lib/whatsapp/mirror-inbound-media'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import {
  matchWebhookSignature,
  signerMayActFor,
  type AccountAppSecret,
  type WebhookSigner,
} from '@/lib/whatsapp/webhook-signature'
import { runAutomationsForTrigger } from '@/lib/automations/engine'
import { claimFirstInboundMessage } from '@/lib/conversations/first-inbound'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import {
  handleTemplateWebhookChange,
  isTemplateWebhookField,
} from '@/lib/whatsapp/template-webhook'
import {
  recordFlowSubmission,
  resolveFlowSubmission,
  type ResolvedFlowSubmission,
} from '@/lib/whatsapp/wa-flows/submission'
import { submissionVars } from '@/lib/whatsapp/wa-flows/definition'
import { applyMessageStatus } from '@/lib/whatsapp/message-status-sync'

// The `after()` callback in POST runs within this route's max duration.
// Inbound processing can fan out to per-media Meta verification calls, so
// give it headroom beyond the platform default (Vercel clamps this to the
// plan's ceiling). Tune as needed.
export const maxDuration = 60

// Lazy-initialized to avoid build-time crash when env vars are missing
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

// ============================================================
// Webhook event logging (migration 047) — the evidence trail the
// settings panel streams. One row per webhook change plus verification
// attempts; the service-role client is the only writer because Meta
// traffic has no user session.
//
// NEVER throws, and failures to record log to the console only: the
// log table is the diagnostic, so a broken diagnostic must not be
// able to take the webhook down with it.
// ============================================================
async function logWebhookEvent(event: {
  account_id?: string | null
  phone_number_id?: string | null
  event_type: 'message' | 'status' | 'template' | 'verification' | 'error' | 'call'
  outcome: 'processed' | 'ignored' | 'dropped' | 'error'
  summary?: string | null
  payload?: unknown
  error?: string | null
}) {
  const { error: insertError } = await supabaseAdmin()
    .from('whatsapp_webhook_logs')
    .insert({
      account_id: event.account_id ?? null,
      phone_number_id: event.phone_number_id ?? null,
      event_type: event.event_type,
      status: event.outcome,
      summary: event.summary ?? null,
      // Raw Meta body or a derived object; jsonb accepts both scalar
      // and document values, and no caller passes a secret.
      payload: event.payload === undefined ? null : event.payload,
      error: event.error ?? null,
    })
  if (insertError) {
    console.error('[webhook-log] failed to record event:', insertError)
  }
}

// Secrets belong to the OTHER Meta apps this deployment serves
// (migration 048): a business whose number is delivered by an app
// other than the deployment's own carries its app secret on its
// whatsapp_config row. Fetched fresh each POST — the table is tiny,
// and secrets rotate through the settings UI, so nothing is cached.
// Decrypt failures (wrong ENCRYPTION_KEY after a rotation) skip the
// row rather than rejecting legit traffic from other secrets.
async function collectAccountAppSecrets(): Promise<AccountAppSecret[]> {
  const { data, error } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('account_id, meta_app_secret')

  if (error) {
    console.error('[webhook] failed to load per-account app secrets:', error)
    return []
  }

  const secrets: AccountAppSecret[] = []
  for (const row of (data ?? []) as Array<{ account_id: string; meta_app_secret: string | null }>) {
    if (!row?.meta_app_secret) continue
    try {
      secrets.push({ accountId: row.account_id, secret: decrypt(row.meta_app_secret) })
    } catch {
      console.warn('[webhook] a meta_app_secret could not be decrypted — skipping it')
    }
  }
  return secrets
}

/** Pulls the phone number id out of a change payload, if it has one —
 *  used by the catch-all branch so errors still name the number. */
function phoneNumberIdOfChange(change: unknown): string | null {
  if (typeof change !== 'object' || change === null) return null
  if (!('value' in change)) return null
  const value = change.value
  if (typeof value !== 'object' || value === null) return null
  if (!('metadata' in value)) return null
  const metadata = value.metadata
  if (typeof metadata !== 'object' || metadata === null) return null
  if (!('phone_number_id' in metadata)) return null
  const candidate = metadata.phone_number_id
  return typeof candidate === 'string' ? candidate : null
}

interface WhatsAppMessage {
  id: string
  from: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: { id: string; mime_type: string; caption?: string }
  video?: { id: string; mime_type: string; caption?: string }
  document?: { id: string; mime_type: string; filename?: string; caption?: string }
  audio?: { id: string; mime_type: string }
  sticker?: { id: string; mime_type: string }
  location?: { latitude: number; longitude: number; name?: string; address?: string }
  reaction?: { message_id: string; emoji: string }
  /**
   * Set when the customer taps a button or list row on an interactive
   * message we sent. `button_reply.id` / `list_reply.id` is whatever id
   * we put on the button/row when sending — the Flows engine uses this
   * to advance the per-contact run.
   */
  interactive?: {
    type: 'button_reply' | 'list_reply' | 'nfm_reply'
    button_reply?: { id: string; title: string }
    list_reply?: { id: string; title: string; description?: string }
    /**
     * A completed WhatsApp Form (Meta Flow). `response_json` is a JSON
     * *string* of the submitted fields plus the `flow_token` we minted
     * at send time.
     */
    nfm_reply?: { name?: string; body?: string; response_json?: string }
  }
  /**
   * Set when the customer taps a QUICK_REPLY button on a *template*
   * message — a broadcast, or any template send. Meta uses a different
   * envelope from `interactive` above: `type: 'button'`, the label in
   * `button.text`, and the payload configured on the template's button
   * in `button.payload` (Meta's own template editor doesn't ask for a
   * payload and mirrors the label into it).
   */
  button?: { text?: string; payload?: string }
  /** Present when the customer swipe-replies to one of our messages. */
  context?: { id: string }
}

/**
 * One call in `value.calls` — the 'calls' webhook field (users must
 * subscribe to it in the Meta App dashboard). Shapes per Meta docs:
 *
 *   event 'connect'   a call is starting. User-initiated calls carry a
 *                     `session.sdp_type: 'offer'`; business-initiated
 *                     ones answer ours with `sdp_type: 'answer'` — the
 *                     only reliable direction discriminator when the
 *                     event arrives without a `direction` field.
 *   event 'terminate' the call ended. Carries the final `status`
 *                     (string, or a history array like
 *                     ["Failed","Completed"] — the LAST element is
 *                     final), optional start/end UNIX timestamps and
 *                     `duration` seconds.
 */
interface WhatsAppCall {
  id: string
  event: string
  from?: string
  to?: string
  direction?: string
  timestamp?: string
  status?: string | string[]
  duration?: number
  start_time?: string
  end_time?: string
  session?: { sdp_type?: string; sdp?: string }
}

/**
 * A `value.statuses` entry with `type: "call"` (business-initiated calls:
 * RINGING / ACCEPTED / REJECTED) — see handleCallStatusUpdate. Ordinary
 * message updates leave `type` off; see WhatsAppWebhookEntry.statuses.
 */

/** One entry of a status webhook's `errors` array (failed sends). */
interface MetaStatusError {
  code: number
  title: string
  error_data?: { details?: string }
}

interface WhatsAppWebhookEntry {
  id: string
  changes: Array<{
    value: {
      messaging_product: string
      metadata: {
        display_phone_number: string
        phone_number_id: string
      }
      contacts?: Array<{
        profile: { name: string }
        wa_id: string
      }>
      messages?: WhatsAppMessage[]
      statuses?: Array<{
        id: string
        /**
         * Meta tags call-state webhooks with `type: "call"`
         * (RINGING / ACCEPTED / REJECTED); ordinary message updates
         * omit the field. The two live on the same `statuses` array
         * and MUST be routed apart — call statuses have no message_id
         * semantics and would corrupt the delivery-status ladder.
         */
        type?: string
        status: string
        timestamp: string
        recipient_id: string
        errors?: MetaStatusError[]
      }>
      calls?: WhatsAppCall[]
    }
    field: string
  }>
}

// GET - Webhook verification
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const mode = searchParams.get('hub.mode')
    const challenge = searchParams.get('hub.challenge')
    const verifyToken = searchParams.get('hub.verify_token')

    if (mode !== 'subscribe' || !challenge || !verifyToken) {
      return NextResponse.json(
        { error: 'Missing verification parameters' },
        { status: 400 }
      )
    }

    // Fetch all whatsapp configs to check verify tokens
    const { data: configs, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('id, account_id, verify_token')

    if (configError || !configs) {
      console.error('Error fetching configs for verification:', configError)
      return NextResponse.json(
        { error: 'Verification failed' },
        { status: 403 }
      )
    }

    // Check if any config's verify_token matches. Also collect the
    // matching row so we can opportunistically upgrade its token to
    // GCM if it was still in the legacy CBC format.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let matchedConfig: any = null
    for (const config of configs) {
      if (!config.verify_token) continue
      try {
        if (decrypt(config.verify_token) === verifyToken) {
          matchedConfig = config
          break
        }
      } catch {
        // Malformed / wrong-key token row — skip it and keep checking.
      }
    }

    if (matchedConfig) {
      // Record the handshake so the panel shows Meta configured us.
      await logWebhookEvent({
        account_id: matchedConfig.account_id,
        event_type: 'verification',
        outcome: 'processed',
        summary: 'Webhook handshake succeeded (hub.challenge returned)',
      })
      // Fire-and-forget GCM upgrade. Safe to run on every subscribe
      // since it's a no-op once the column is already GCM.
      if (isLegacyFormat(matchedConfig.verify_token)) {
        void supabaseAdmin()
          .from('whatsapp_config')
          .update({ verify_token: encrypt(verifyToken) })
          .eq('id', matchedConfig.id)
          .then(({ error }: { error: unknown }) => {
            if (error) {
              console.warn(
                '[webhook] verify_token GCM upgrade failed:',
                (error as { message?: string })?.message ?? error,
              )
            }
          })
      }
      // Return challenge as plain text
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      })
    }

    // Someone else's webhook pointed at our URL — worth seeing in the
    // panel as dropped traffic with no account of ours behind it.
    await logWebhookEvent({
      event_type: 'verification',
      outcome: 'dropped',
      summary: 'Webhook handshake refused (verify token mismatch)',
    })
    return NextResponse.json(
      { error: 'Verification token mismatch' },
      { status: 403 }
    )
  } catch (error) {
    console.error('Error in webhook GET verification:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

// POST - Receive messages
export async function POST(request: Request) {
  // Read raw body first so we can HMAC-verify the exact bytes Meta
  // signed. request.json() would re-encode and break the signature.
  const rawBody = await request.text()
  const signature = request.headers.get('x-hub-signature-256')

  const accountSecrets = await collectAccountAppSecrets()
  const signer = matchWebhookSignature(rawBody, signature, accountSecrets)
  if (!signer) {
    // 401 (not 200) — we want Meta's delivery dashboard to show failures
    // loudly if a misconfiguration causes signatures to stop matching,
    // rather than silently eating events.
    console.warn('[webhook] rejected request with invalid signature')
    void logWebhookEvent({
      event_type: 'error',
      outcome: 'dropped',
      summary: 'Rejected request with an invalid X-Hub-Signature-256',
      error: 'invalid-signature',
    }).catch(() => null)
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let body: { entry?: WhatsAppWebhookEntry[] }
  try {
    body = JSON.parse(rawBody)
  } catch {
    void logWebhookEvent({
      event_type: 'error',
      outcome: 'dropped',
      summary: 'Rejected request with malformed JSON',
    }).catch(() => null)
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  // Process AFTER the response so we ack Meta within their ~20s timeout
  // (a slow ack triggers Meta retries + duplicate inserts), while still
  // guaranteeing the work runs to completion.
  //
  // This MUST use `after()` rather than a detached `processWebhook(body)`
  // promise: on serverless platforms (we run on Vercel) the function can
  // be frozen or terminated the moment the response is sent, so a floating
  // promise's DB writes are not guaranteed to finish. That dropped a
  // non-deterministic *subset* of inbound messages — contacts/conversations
  // were created but the message insert never landed, leaving conversations
  // that show in the inbox with an empty thread, and no logs to explain it
  // (see issue #301). `after()` hands the callback to the runtime, which
  // keeps the function alive until it resolves (within the route's
  // maxDuration).
  after(async () => {
    try {
      await processWebhook(body, signer)
    } catch (error) {
      console.error('Error processing webhook:', error)
    }
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

async function processWebhook(
  body: { entry?: WhatsAppWebhookEntry[] },
  signer: WebhookSigner,
) {
  if (!body.entry) return

  for (const entry of body.entry) {
    for (const change of entry.changes) {
      // Every change is recorded for the settings panel (047), whatever
      // the outcome — a row the panel shows is the contract, and the
      // catch-all below must still record if a branch throws.
      try {
        await processChange(change, entry.id, signer)
      } catch (error) {
        console.error('Error processing webhook change:', error)
        await logWebhookEvent({
          phone_number_id: phoneNumberIdOfChange(change),
          event_type: 'error',
          outcome: 'error',
          summary: `Change processing failed on field '${change?.field ?? 'unknown'}'`,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  // Retention (047): prune events older than 7 days. One DELETE per
  // webhook POST is cheap and keeps the log bounded without new
  // infrastructure; a failure here is console-level noise only.
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
  const { error: pruneError } = await supabaseAdmin()
    .from('whatsapp_webhook_logs')
    .delete()
    .lt('created_at', cutoff)
  if (pruneError) {
    console.warn('[webhook-log] prune failed:', pruneError)
  }
}

async function processChange(
  change: WhatsAppWebhookEntry['changes'][number],
  // `entry.id` — the WABA id for template events. Template updates are
  // scoped to the accounts connected to it (ported from upstream 9468def).
  entryId?: string,
  // Who signed the delivery. A change is only applied to an account the
  // signer may act for: the deployment's own app, or that account's own
  // app secret — never another account's (see signerMayActFor).
  signer: WebhookSigner = { env: true, accountIds: new Set() },
) {
  // Template-lifecycle events (status / quality / components
  // updates from Meta) come in on a different change.field and
  // have a different value shape — route them through the
  // dedicated handler. Skip the messaging branches below so we
  // don't try to read message-shaped fields off a template event.
  if (isTemplateWebhookField(change.field)) {
    await handleTemplateWebhookChange(
      {
        field: change.field,
        value: change.value as unknown,
        wabaId: entryId,
        mayActFor: (accountId) => signerMayActFor(signer, accountId),
      },
      supabaseAdmin(),
    )
    await logWebhookEvent({
      event_type: 'template',
      outcome: 'processed',
      summary: `Template event on field '${change.field}'`,
      payload: change.value,
    })
    return
  }

  const value = change.value

  // Bind the delivery to the tenant that owns the receiving number.
  const changePhoneNumberId = value?.metadata?.phone_number_id
  if (changePhoneNumberId && !signer.env) {
    const owner = await resolveAccountForPhoneNumber(changePhoneNumberId)
    if (owner && !signerMayActFor(signer, owner)) {
      console.warn(
        '[webhook] delivery signed by another account\'s app secret — dropped for phone_number_id',
        changePhoneNumberId,
      )
      await logWebhookEvent({
        account_id: owner,
        phone_number_id: changePhoneNumberId,
        event_type: 'error',
        outcome: 'dropped',
        summary: "Rejected a delivery signed by a different account's app secret",
        error: 'signer-account-mismatch',
      })
      return
    }
  }

  // ------------------------------------------------------------
  // Call events (the 'calls' webhook field). Route on SHAPE, not on
  // `change.field` — Meta puts connect/terminate on field 'calls' but
  // call STATUS events on the same envelope under `status.type`.
  // ------------------------------------------------------------
  if (value.calls) {
    await handleCallsChange(value)
    await logWebhookEvent({
      phone_number_id: value.metadata?.phone_number_id ?? null,
      event_type: 'call',
      outcome: 'processed',
      summary: `${value.calls.length} call event${
        value.calls.length === 1 ? '' : 's'
      } (${value.calls.map((c) => c.event ?? 'unknown').join(', ')})`,
      payload: value,
    })
    return
  }

  // Handle status updates — call-state entries (type: "call", below)
  // are pulled out first: they name a WhatsApp CALL id, not a message
  // id, and letting them reach handleStatusUpdate would re-ladder the
  // delivery-status ladder against a foreign key.
  if (value.statuses) {
    const callStatuses = value.statuses.filter((s) => s.type === 'call')
    const messageStatuses = value.statuses.filter((s) => s.type !== 'call')

    for (const callStatus of callStatuses) {
      await handleCallStatusUpdate(callStatus)
    }
    // Statuses only touch the messages of the account that owns the
    // delivering number — a wamid is not globally unique.
    const statusAccountId =
      messageStatuses.length > 0
        ? await resolveAccountForPhoneNumber(value.metadata?.phone_number_id)
        : null
    for (const status of messageStatuses) {
      await handleStatusUpdate(status, statusAccountId)
    }
    await logWebhookEvent({
      phone_number_id: value.metadata?.phone_number_id ?? null,
      event_type: messageStatuses.length > 0 ? 'status' : 'call',
      outcome: 'processed',
      summary:
        `${messageStatuses.length} delivery status update${
          messageStatuses.length === 1 ? '' : 's'
        } (${messageStatuses.map((s) => s.status).join(', ')})` +
        (callStatuses.length > 0
          ? ` + ${callStatuses.length} call status (${callStatuses
              .map((s) => s.status)
              .join(', ')})`
          : ''),
      payload: value,
    })
  }

  // Handle incoming messages
  if (!value.messages || !value.contacts) return

  const phoneNumberId = value.metadata.phone_number_id

  // Find user's config by phone_number_id. `.single()` returns
  // PGRST116 for both 0 rows AND ≥2 rows — distinguish them so
  // operators see the real cause in logs. ≥2 rows shouldn't happen
  // post-migration 013 (UNIQUE constraint), but a row created
  // before the constraint, or a race, would still surface here.
  const { data: configRows, error: configError } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('*')
    .eq('phone_number_id', phoneNumberId)

  if (configError) {
    console.error(
      'Error fetching whatsapp_config for phone_number_id:',
      phoneNumberId,
      configError
    )
    await logWebhookEvent({
      phone_number_id: phoneNumberId,
      event_type: 'error',
      outcome: 'error',
      summary: 'Config lookup failed for an inbound message',
      error: configError.message,
    })
    return
  }

  if (!configRows || configRows.length === 0) {
    console.error('No config found for phone_number_id:', phoneNumberId)
    await logWebhookEvent({
      phone_number_id: phoneNumberId,
      event_type: 'message',
      outcome: 'dropped',
      summary: `Inbound traffic has no matching WhatsApp connection (phone_number_id ${phoneNumberId})`,
      payload: value,
    })
    return
  }

  if (configRows.length > 1) {
    console.error(
      `Multiple configs (${configRows.length}) found for phone_number_id:`,
      phoneNumberId,
      '— inbound message dropped. Resolve duplicates so each number maps to a single account.',
      'Account owners:',
      configRows.map((r: { account_id: string; user_id: string }) => `${r.account_id} (admin ${r.user_id})`)
    )
    await logWebhookEvent({
      phone_number_id: phoneNumberId,
      event_type: 'error',
      outcome: 'error',
      summary: `${configRows.length} WhatsApp connections claim phone_number_id ${phoneNumberId} — inbound dropped`,
      payload: value,
    })
    return
  }

  const config = configRows[0]

  const decryptedAccessToken = decrypt(config.access_token)

  for (let i = 0; i < value.messages.length; i++) {
    const message = value.messages[i]
    const contact = value.contacts[i] || value.contacts[0]

    await processMessage(
      message,
      contact,
      // Tenancy — drives every contact / conversation lookup
      // and the engines' active-row dispatch.
      config.account_id,
      // Audit / sender-of-record — used as the user_id on row
      // inserts that need it for NOT NULL FK compliance. Always
      // the admin who saved the WhatsApp config.
      config.user_id,
      decryptedAccessToken,
      // Default ON: the column is NOT NULL DEFAULT TRUE, but a row
      // read before migration 039 lands would have it undefined,
      // and losing attachments is the failure mode worth avoiding.
      config.mirror_inbound_media !== false
    )
  }

  await logWebhookEvent({
    account_id: config.account_id,
    phone_number_id: phoneNumberId,
    event_type: 'message',
    outcome: 'processed',
    summary: `${value.messages.length} inbound message${
      value.messages.length === 1 ? '' : 's'
    } received`,
    payload: value,
  })
}

async function resolveAccountForPhoneNumber(
  phoneNumberId: string | undefined
): Promise<string | null> {
  if (!phoneNumberId) return null
  const { data, error } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('account_id')
    .eq('phone_number_id', phoneNumberId)

  if (error) {
    console.error('Error resolving account for status update:', phoneNumberId, error)
    return null
  }
  if (!data || data.length !== 1) {
    console.error(
      `Status update for phone_number_id ${phoneNumberId} matched ${data?.length ?? 0} configs; message statuses skipped`
    )
    return null
  }
  return data[0].account_id
}

function metaTimestampToIso(timestamp: string): string | null {
  const seconds = Number.parseInt(timestamp, 10)
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null
}

// The happy-path status ladder — pending → sent → delivered → read →
// replied. Webhook replays must never regress a recipient back down
// this ladder.
//
// `failed` is NOT on this ladder. It's a terminal side branch that is
// only valid from the early states (pending / sent) — once Meta has
// delivered or the user has read or replied, a later "failed" status
// event is a bug in Meta's pipeline or a spoof attempt and must be
// ignored.
const RECIPIENT_STATUS_LADDER = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
] as const

function ladderLevel(s: string): number {
  const idx = (RECIPIENT_STATUS_LADDER as readonly string[]).indexOf(s)
  return idx < 0 ? -1 : idx
}

/**
 * Can a recipient transition from `current` to `incoming`?
 *   - Along the ladder, only forward moves are allowed.
 *   - `failed` is accepted only from `pending` or `sent`; it's refused
 *     once the recipient has reached any of the success states.
 */
function isValidStatusTransition(current: string, incoming: string): boolean {
  if (incoming === 'failed') {
    return current === 'pending' || current === 'sent'
  }
  if (current === 'failed') {
    return false // failed is terminal
  }
  const ci = ladderLevel(current)
  const ii = ladderLevel(incoming)
  if (ii < 0) return false // unknown incoming status
  if (ci < 0) return true // unknown current — accept anything on the ladder
  return ii > ci
}

async function handleStatusUpdate(
  status: {
    id: string
    status: string
    timestamp: string
    recipient_id: string
    errors?: MetaStatusError[]
  },
  accountId: string | null
) {
  // Meta's reason for a failed send (#535). Only read on `failed`; a
  // later non-failed status for the same wamid leaves the error
  // columns alone rather than clearing them, so the reason survives.
  const failure =
    status.status === 'failed' && status.errors?.[0]
      ? {
          code: status.errors[0].code,
          title: status.errors[0].title,
          details: status.errors[0].error_data?.details ?? null,
        }
      : null

  if (failure) {
    console.warn(
      `WhatsApp message ${status.id} failed: [${failure.code}] ${failure.title}` +
        (failure.details ? ` — ${failure.details}` : '')
    )
  }

  const advancedMessages = accountId
    ? await applyMessageStatus(supabaseAdmin(), accountId, {
        wamid: status.id,
        status: status.status,
        failure,
        statusAt: metaTimestampToIso(status.timestamp),
      })
    : []

  // Webhook fan-out for this status change happens at the END of this
  // handler (after the broadcast mirror below), so a slow subscriber
  // endpoint can't delay the broadcast_recipients update.

  // 2) Mirror onto broadcast_recipients via whatsapp_message_id
  //    (added in migration 003). The aggregate trigger on
  //    broadcast_recipients re-derives the parent broadcast's
  //    sent/delivered/read/failed counts automatically.
  const tsIso = new Date(parseInt(status.timestamp) * 1000).toISOString()

  // Scoped to the account that owns the delivering number (ported from
  // upstream 9468def): a wamid is not globally unique, and an event whose
  // number matches no account must change nothing.
  const { data: recipient, error: recFetchErr } = accountId
    ? await supabaseAdmin()
        .from('broadcast_recipients')
        .select('id, status, broadcasts!inner(account_id)')
        .eq('whatsapp_message_id', status.id)
        .eq('broadcasts.account_id', accountId)
        .maybeSingle()
    : { data: null, error: null }

  if (recFetchErr) {
    console.error('Error fetching broadcast recipient:', recFetchErr)
  } else if (
    recipient &&
    // Guard transitions — forward-only on the success ladder, and
    // `failed` only from pre-delivered states.
    isValidStatusTransition(recipient.status, status.status)
  ) {
    const update: Record<string, unknown> = { status: status.status }
    if (status.status === 'sent' && !('sent_at' in update)) update.sent_at = tsIso
    if (status.status === 'delivered') update.delivered_at = tsIso
    if (status.status === 'read') update.read_at = tsIso

    const { error: recUpdateErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update(update)
      .eq('id', recipient.id)

    if (recUpdateErr) {
      console.error('Error updating broadcast recipient status:', recUpdateErr)
    }
  }

  // 3) Webhook fan-out for messages we store (inbox / API sends).
  //    Runs last so a slow subscriber can't delay the mirrors above.
  if (!accountId) return
  for (const advanced of advancedMessages) {
    await dispatchWebhookEvent(
      supabaseAdmin(),
      accountId,
      'message.status_updated',
      {
        whatsapp_message_id: status.id,
        conversation_id: advanced.conversation_id,
        status: status.status,
      }
    )
  }
}

// ============================================================
// WhatsApp calls (the 'calls' webhook field — migration 052).
//
// This route records calls; it does not host call media. Answering
// happens in the agent's browser over WebRTC (migration 053,
// /api/whatsapp/calls, components/calls/incoming-call.tsx), fed by the
// SDP offer stored here. So:
//
//   connect   → a canonical whatsapp_calls row (later events update it);
//               a user-initiated connect also stores the customer's SDP
//               offer, whose INSERT rings the dashboard.
//   terminate → same row finalized (status/start/end/duration) PLUS a
//               projection row in `messages` (content_type 'call',
//               message_id = the call id) so the inbox timeline, the
//               /api/v1 conversation feed and MCP list_messages all
//               show the call with no changes of their own.
//
// Call STATE webhooks (value.statuses entries with type: "call",
// RINGING / ACCEPTED / REJECTED for business-initiated calls) are
// routed here from processChange so they never touch the message
// delivery ladder.
// ============================================================

/** Final status of a terminate payload: `"Completed"` or the LAST
 *  element of a status history array like ["Failed","Completed"]. */
function callFinalStatus(status: WhatsAppCall['status']): string | null {
  if (!status) return null
  if (Array.isArray(status)) return status[status.length - 1] ?? null
  return status
}

/** `duration` seconds → a compact human summary. */
function formatCallDuration(duration: number | undefined): string | null {
  if (!duration || duration <= 0) return null
  const hours = Math.floor(duration / 3600)
  const minutes = Math.floor((duration % 3600) / 60)
  const seconds = duration % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${minutes}:${ss}`
}

function unixToIso(unixSeconds: string | undefined): string | null {
  if (!unixSeconds || !/^\d+$/.test(unixSeconds)) return null
  return new Date(parseInt(unixSeconds, 10) * 1000).toISOString()
}

function callSummary(call: WhatsAppCall, direction: string): string {
  const duration = formatCallDuration(call.duration)
  const status = callFinalStatus(call.status)
  if (status === 'Completed' || (duration && status !== 'Failed')) {
    return `Call (${duration ?? 'completed'})`
  }
  return direction === 'USER_INITIATED'
    ? 'Missed call' // the user rang and no agent answered
    : `Call not completed${status ? ` (${status})` : ''}`
}

async function handleCallsChange(value: WhatsAppWebhookEntry['changes'][number]['value']) {
  const phoneNumberId = value.metadata?.phone_number_id
  if (!phoneNumberId) {
    console.warn('[webhook] call change without metadata.phone_number_id')
    return
  }

  // Same config lookup as the messages branch: 0 rows drop, ≥2 rows
  // error — a config race (pre-unique-index row) must not double-count
  // against whichever account won.
  const { data: configRows, error: configError } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('account_id, user_id')
    .eq('phone_number_id', phoneNumberId)

  if (configError || !configRows || configRows.length === 0) {
    await logWebhookEvent({
      phone_number_id: phoneNumberId,
      event_type: 'call',
      outcome: 'dropped',
      summary: 'No config found for a calls-field event',
      error: configError?.message ?? null,
    })
    return
  }
  if (configRows.length > 1) {
    console.error(
      '[webhook] duplicate whatsapp_config rows for phone_number_id:',
      phoneNumberId
    )
    await logWebhookEvent({
      phone_number_id: phoneNumberId,
      event_type: 'call',
      outcome: 'error',
      summary: 'Multiple configs share this phone_number_id — call dropped',
    })
    return
  }
  const config = configRows[0]

  for (let i = 0; i < value.calls!.length; i++) {
    const call = value.calls![i]
    if (!call.id || !call.event) continue

    // `direction` arrives with terminate (and business-initiated
    // connect); a user-initiated connect without it carries their SDP
    // offer — the reliable discriminator. wa_id/contacts map 1:1 with
    // calls like message envelopes do.
    const direction =
      call.direction ??
      (call.session?.sdp_type === 'answer'
        ? 'BUSINESS_INITIATED'
        : 'USER_INITIATED')
    const contactEnvelope = value.contacts?.[i] ?? value.contacts?.[0]

    // Find-or-create the contact (username-adopted users without a
    // phone cannot be keyed — findOrCreateContact handles the blank
    // phone as a phone string, so skip those with a log).
    const waPhone = contactEnvelope?.wa_id
    let contactId: string | null = null
    let conversation: { id: string; created?: boolean } | null = null
    if (waPhone && call.id) {
      const contactOutcome = await findOrCreateContact(
        config.account_id,
        config.user_id,
        normalizePhone(waPhone),
        contactEnvelope?.profile?.name ?? ''
      )
      if (contactOutcome) {
        const contactRecord = contactOutcome.contact
        contactId = contactRecord.id
        const convResult = await findOrCreateConversation(
          config.account_id,
          config.user_id,
          contactRecord.id
        )
        if (convResult) {
          conversation = convResult.conversation
          if (convResult.created) {
            await dispatchWebhookEvent(
              supabaseAdmin(),
              config.account_id,
              'conversation.created',
              {
                conversation_id: conversation!.id,
                contact_id: contactId,
              }
            )
          }
        }
      } else {
        console.warn('[webhook] call contact could not be resolved:', waPhone)
      }
    } else {
      console.warn('[webhook] call webhook without a resolvable phone — recording without contact')
    }

    // Canonical row. ON CONFLICT (call_id) DO UPDATE — terminate may
    // arrive for a call whose connect was lost, and a redelivered
    // terminate must not duplicate the row either.
    await upsertWhatsAppCall(config.account_id, phoneNumberId, call, {
      direction,
      contactId,
      conversationId: conversation?.id ?? null,
    })

    if (call.event === 'terminate' && conversation) {
      const freshProjection = await projectCallMessage(
        config,
        call,
        direction,
        conversation
      )
      const finalStatus = callFinalStatus(call.status)

      if (freshProjection) {
        await dispatchWebhookEvent(
          supabaseAdmin(),
          config.account_id,
          'call.ended',
          {
            whatsapp_call_id: call.id,
            direction,
            status: finalStatus,
            duration_seconds: call.duration ?? null,
            conversation_id: conversation!.id,
            contact_id: contactId,
          }
        )
      }
    }
  }
}

async function upsertWhatsAppCall(
  accountId: string,
  phoneNumberId: string,
  call: WhatsAppCall,
  resolve: {
    direction: string
    contactId: string | null
    conversationId: string | null
  }
) {
  const finalStatus = callFinalStatus(call.status)
  // Only a user-initiated connect carries the offer the browser answers.
  // Other events leave the column out of the upsert so a later terminate
  // never wipes it.
  const offer =
    call.event === 'connect' && call.session?.sdp_type === 'offer' && call.session.sdp
      ? { sdp_offer: call.session.sdp }
      : {}
  const { error } = await supabaseAdmin()
    .from('whatsapp_calls')
    .upsert(
      {
        ...offer,
        account_id: accountId,
        phone_number_id: phoneNumberId,
        call_id: call.id,
        wa_id: null,
        direction: resolve.direction,
        status: finalStatus,
        start_time: unixToIso(call.start_time),
        end_time: unixToIso(call.end_time),
        duration_seconds: call.duration ?? null,
        contact_id: resolve.contactId,
        conversation_id: resolve.conversationId,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'call_id' }
    )
  if (error) {
    console.error('Error upserting whatsapp_calls row:', error)
  }
}

/**
 * The inbox timeline projection. Terminated calls become messages with
 * content_type 'call' and message_id = the WhatsApp call id — already
 * globally unique, so the same (conversation_id, message_id) idempotency
 * anchor as every other message (migration 037) covers Meta redeliveries.
 * `wa_id` rides in the call row; the message keeps just the summary.
 */
async function projectCallMessage(
  config: { account_id: string; user_id: string },
  call: WhatsAppCall,
  direction: string,
  conversation: { id: string; created?: boolean }
) {
  const userInitiated = direction === 'USER_INITIATED'
  const summarize = callSummary(call, direction)

  const { data: insertedRows, error: msgError } = await supabaseAdmin()
    .from('messages')
    .upsert(
      {
        conversation_id: conversation.id,
        sender_type: userInitiated ? 'customer' : 'agent',
        content_type: 'call',
        content_text: summarize,
        message_id: call.id,
        status: 'delivered',
        created_at: unixToIso(call.timestamp ?? call.end_time) ?? new Date().toISOString(),
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }
    )
    .select('id')

  if (msgError) {
    console.error('Error projecting call message:', msgError)
    return false
  }
  // Replay: the projection row already exists — skip every fan-out.
  if (!insertedRows || insertedRows.length === 0) {
    console.info('[webhook] duplicate call projection ignored:', call.id)
    return false
  }

  // A customer's (missed) call is still customer activity on the
  // thread: bump unread + last-message DB-side exactly like an inbound
  // message, and re-open the conversation. Business-initiated calls
  // are our own action — no unread bump.
  if (userInitiated) {
    const { error: convError } = await supabaseAdmin().rpc(
      'bump_conversation_on_inbound',
      {
        p_conversation_id: conversation.id,
        p_last_message_text: summarize,
      }
    )
    if (convError) {
      console.error('Error bumping conversation for call:', convError)
    }
    await reopenClosedConversation(supabaseAdmin(), conversation)
  }

  return true
}

/** Business-initiated call state (RINGING / ACCEPTED / REJECTED). The
 *  `call_id` is globally unique, so the update is account-safe as-is;
 *  0 rows means the event predates our record (or belongs to a call
 *  started by an external integration) — the change-level log covers
 *  observability, nothing to fan out. */
async function handleCallStatusUpdate(status: {
  id: string
  status: string
}) {
  if (!status.id) return
  const { error } = await supabaseAdmin()
    .from('whatsapp_calls')
    .update({ status: status.status, updated_at: new Date().toISOString() })
    .eq('call_id', status.id)
  if (error) {
    console.error('Error updating call status:', error)
  }
}

/**
 * If an inbound message's sender is on a still-unreplied
 * broadcast_recipients row, flip it to `replied` so the reply count
 * advances on the parent broadcast.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
async function flagBroadcastReplyIfAny(accountId: string, contactId: string) {
  try {
    // Most recent outbound broadcast in this account that hasn't
    // been replied to yet. Account-scoped so a shared inbox reply
    // marks the broadcast as replied regardless of which teammate
    // sent it.
    const { data: recs, error } = await supabaseAdmin()
      .from('broadcast_recipients')
      .select('id, status, broadcast_id, broadcasts!inner(account_id)')
      .eq('contact_id', contactId)
      .eq('broadcasts.account_id', accountId)
      .in('status', ['sent', 'delivered', 'read'])
      .order('created_at', { ascending: false })
      .limit(1)

    if (error || !recs || recs.length === 0) return

    const row = recs[0]
    const { error: updErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update({ status: 'replied', replied_at: new Date().toISOString() })
      .eq('id', row.id)

    if (updErr) {
      console.error('Error marking broadcast recipient replied:', updErr)
    }
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err)
  }
}

/**
 * Resolve a Meta-side message_id into the matching internal UUID, scoped
 * to one conversation. Returns null when we never received the parent
 * (e.g. a swipe-reply to a message older than this CRM install).
 */
async function lookupInternalIdByMetaId(
  metaId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', metaId)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[webhook] lookupInternalIdByMetaId failed:', error.message)
    return null
  }
  return data?.id ?? null
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 *
 * Best-effort: a missing parent (we never received it) is logged and
 * skipped so the webhook still acks 200 to Meta.
 */
async function handleReaction(
  message: WhatsAppMessage,
  conversationId: string,
  contactId: string
) {
  const reaction = message.reaction
  if (!reaction?.message_id) return

  const targetInternalId = await lookupInternalIdByMetaId(
    reaction.message_id,
    conversationId
  )
  if (!targetInternalId) {
    console.warn(
      '[webhook] reaction target message not found; skipping',
      reaction.message_id
    )
    return
  }

  // Empty emoji = removal (per Meta's Cloud API spec).
  if (!reaction.emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetInternalId)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId)
    if (delError) {
      console.error('[webhook] reaction delete failed:', delError.message)
    }
    return
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji: reaction.emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    )
  if (upsertError) {
    console.error('[webhook] reaction upsert failed:', upsertError.message)
  }
}

async function processMessage(
  message: WhatsAppMessage,
  contact: { profile: { name: string }; wa_id: string },
  // Tenancy. Resolved from the matched whatsapp_config row; every
  // contact / conversation / message row created downstream is
  // stamped with this so any member of the account can see it.
  accountId: string,
  // Sender-of-record for inserts that need a NOT NULL user_id FK
  // (contacts, conversations). Always the admin who saved the
  // WhatsApp config; the choice is arbitrary post-017 but stable.
  configOwnerUserId: string,
  accessToken: string,
  // Per-account opt-out for the inbound-media mirror (migration 039).
  // See parseMessageContent for what it turns off.
  mirrorMedia: boolean
) {
  const senderPhone = normalizePhone(message.from)
  const contactName = contact.profile.name

  // Find or create contact
  const contactOutcome = await findOrCreateContact(
    accountId,
    configOwnerUserId,
    senderPhone,
    contactName
  )
  if (!contactOutcome) return
  const contactRecord = contactOutcome.contact

  // Find or create conversation
  const convResult = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contactRecord.id
  )
  if (!convResult) return
  const conversation = convResult.conversation

  // Emit conversation.created as soon as the thread is opened — BEFORE
  // the reaction short-circuit below — so a conversation first opened by
  // a reaction still fires the event, and a subscriber always sees the
  // thread open before its first message.received.
  if (convResult.created) {
    await dispatchWebhookEvent(supabaseAdmin(), accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
    })
  }

  // Reactions short-circuit here — they aren't messages. We never insert
  // into `messages`, never bump unread_count, never update last_message_text.
  // Done before parseMessageContent so the media-URL fetch is skipped.
  if (message.type === 'reaction') {
    await handleReaction(message, conversation.id, contactRecord.id)
    return
  }

  // Parse message content based on type
  const parsed = await parseMessageContent(
    message,
    accessToken,
    mirrorMedia ? { accountId } : null
  )
  const { mediaUrl, mediaType, interactiveReplyId } = parsed
  let { contentText } = parsed

  // A completed WhatsApp Form. Resolved BEFORE the idempotent insert —
  // lookups only — so the message row carries the readable summary and
  // the submitted fields; the writes wait until we know this delivery
  // isn't a replay (recordFlowSubmission, below the insert).
  let flowSubmission: ResolvedFlowSubmission | null = null
  if (message.type === 'interactive' && message.interactive?.type === 'nfm_reply') {
    flowSubmission = await resolveFlowSubmission(supabaseAdmin(), {
      accountId,
      conversationId: conversation.id,
      responseJson: message.interactive.nfm_reply?.response_json,
      contextWamid: message.context?.id ?? null,
    })
    contentText = flowSubmission.summary
  }

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  let replyToInternalId: string | null = null
  if (message.context?.id) {
    replyToInternalId = await lookupInternalIdByMetaId(
      message.context.id,
      conversation.id
    )
    if (!replyToInternalId) {
      console.warn(
        '[webhook] reply context parent not found:',
        message.context.id
      )
    }
  }

  // Insert message — field names MUST match the messages table schema
  // (see supabase/migrations/001_initial_schema.sql):
  //   conversation_id, sender_type, content_type, content_text,
  //   media_url, media_type, template_name, message_id, status,
  //   created_at

  // The messages.content_type CHECK constraint (widened in migration 010
  // to add 'interactive' for button/list taps) allows:
  //   text, image, document, audio, video, location, template, interactive
  // Map incoming WhatsApp types that aren't in that list to the closest
  // allowed value so the INSERT doesn't fail with a constraint error.
  const ALLOWED_CONTENT_TYPES = new Set([
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive',
  ])
  const contentType = ALLOWED_CONTENT_TYPES.has(message.type)
    ? message.type
    : message.type === 'sticker'
      ? 'image'         // stickers are images
      : message.type === 'button'
        ? 'interactive' // template quick-reply tap (issue #478)
        : 'text'        // reaction, unknown → text fallback

  const receivedAt = new Date(parseInt(message.timestamp) * 1000).toISOString()

  // Idempotent insert. Meta retries webhook deliveries (a slow ack, a
  // transient 5xx), and each retry replays the exact same message.id. The
  // unique index on (conversation_id, message_id) added in migration 037
  // makes a replay conflict; `ignoreDuplicates` turns that into an ON
  // CONFLICT DO NOTHING, and the `.select()` then returns the inserted row
  // ONLY on a genuine first insert — an empty result means this delivery
  // was a replay. This is the single idempotency boundary that must sit
  // BEFORE the unread bump and all downstream fan-out below (issue #367).
  const { data: insertedRows, error: msgError } = await supabaseAdmin()
    .from('messages')
    .upsert(
      {
        conversation_id: conversation.id,
        sender_type: 'customer',
        content_type: contentType,
        content_text: contentText,
        media_url: mediaUrl,
        // Meta's MIME type for the attachment (migration 039). Was
        // discarded before, which forced the download path to guess an
        // extension from the fetched blob — impossible to do until the
        // bytes had already been fetched successfully.
        media_type: mediaType,
        message_id: message.id,
        status: 'delivered',
        created_at: receivedAt,
        reply_to_message_id: replyToInternalId,
        // Only populated for content_type='interactive'. Migration 010 added
        // the column; null for every other content_type so existing inserts
        // behave identically.
        interactive_reply_id: interactiveReplyId,
        // Only set for a completed WhatsApp Form (migration 050).
        flow_response: flowSubmission?.messageFlowResponse ?? null,
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }
    )
    .select('id')

  if (msgError) {
    console.error('Error inserting message:', msgError)
    return
  }

  // Replayed delivery: the message already exists, so acknowledge it as a
  // no-op. Returning here is what keeps a retry from double-bumping unread,
  // re-advancing flows, re-firing automations, re-invoking AI handling, and
  // re-dispatching public webhooks (issue #367).
  if (!insertedRows || insertedRows.length === 0) {
    console.info(
      '[webhook] duplicate inbound message ignored (idempotent replay):',
      message.id
    )
    return
  }

  // Form submission side effects — after the replay check, so a retried
  // delivery doesn't double-record the response or re-run mappings.
  if (flowSubmission) {
    await recordFlowSubmission(supabaseAdmin(), {
      accountId,
      contactId: contactRecord.id,
      conversationId: conversation.id,
      messageId: (insertedRows[0] as { id: string }).id,
      waMessageId: message.id,
      submission: flowSubmission,
    })
  }

  const isFirstInboundMessage = await claimFirstInboundMessage(
    supabaseAdmin(),
    conversation,
    receivedAt
  )

  // Update conversation. The unread bump is done DB-side (migration 037's
  // bump_conversation_on_inbound) rather than as a read-modify-write of the
  // snapshot loaded above: two inbound messages for the same conversation
  // can process concurrently, and computing `snapshot + 1` in the app let
  // both reads see the same value and write the same increment, losing one
  // (issue #369). The RPC increments in a single UPDATE and refreshes the
  // last-message summary in the same statement.
  const { error: convError } = await supabaseAdmin().rpc(
    'bump_conversation_on_inbound',
    {
      p_conversation_id: conversation.id,
      p_last_message_text: contentText || `[${message.type}]`,
    }
  )

  if (convError) {
    console.error('Error updating conversation:', convError)
  }

  // A customer writing again re-opens the thread (issue #409). Kept as a
  // separate conditional statement rather than a `status` field on the
  // update above so the write can be gated on the row's CURRENT status in
  // SQL — see the helper for why that matters.
  await reopenClosedConversation(supabaseAdmin(), conversation)

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger installed in migration 003).
  await flagBroadcastReplyIfAny(accountId, contactRecord.id)

  // ============================================================
  // Flow runner dispatch.
  //
  // If the runner consumes the message (it either advanced an active
  // run or started a new one), we suppress the `new_message_received`
  // + `keyword_match` automation triggers for this inbound. Customer
  // is navigating the bot menu, not sending a fresh trigger word
  // that should fork into automations.
  //
  // The relationship-level triggers (`new_contact_created`,
  // `first_inbound_message`) still fire even when consumed — those
  // are about WHO is messaging, not what they said.
  //
  // Awaited (not fire-and-forget) because we need the `consumed`
  // result before deciding whether to dispatch automations. The
  // runner has its own try/catch and never throws. Accounts with
  // no active flows take the runner's early-exit "no_match" path
  // basically for free (one indexed SELECT for the active run).
  // ============================================================
  const flowResult = await dispatchInboundToFlows({
    accountId,
    userId: configOwnerUserId,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    message: flowSubmission
      ? {
          kind: 'form_reply',
          flow_token: flowSubmission.flowToken,
          flow_run_id: flowSubmission.flowRunId,
          meta_flow_id: flowSubmission.metaFlowId,
          fields: flowSubmission.fields,
          meta_message_id: message.id,
        }
      : interactiveReplyId
        ? {
            kind: 'interactive_reply',
            reply_id: interactiveReplyId,
            reply_title: contentText ?? '',
            meta_message_id: message.id,
          }
        : {
            kind: 'text',
            text: contentText ?? message.text?.body ?? '',
            meta_message_id: message.id,
          },
    isFirstInboundMessage,
  })
  const flowConsumed = flowResult.consumed

  // Fire any automations that react to this webhook event. All dispatches
  // run here (not earlier) so the contact, conversation, and inbound
  // message all exist before any step — including send_message — runs.
  // Fire-and-forget: a slow or failing automation must not block the
  // webhook's 200 OK response to Meta.
  const inboundText = contentText ?? message.text?.body ?? ''
  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
    | 'form_submitted'
  )[] = []
  // Content-level triggers are suppressed when a flow consumed the
  // message — see the comment block above.
  if (!flowConsumed) {
    automationTriggers.push('new_message_received')
    // A form submission's content_text is our generated summary, not
    // something the customer typed — keyword-matching it would fire
    // keyword automations on field labels and values.
    if (flowSubmission) automationTriggers.push('form_submitted')
    else automationTriggers.push('keyword_match')
    // Interactive tap → fire the interactive_reply trigger too (only
    // meaningful when a button/list reply actually arrived). Enables
    // automation-only chained menus; when a Flow owns the menu it will
    // have consumed the reply and this is skipped.
    if (interactiveReplyId) {
      automationTriggers.push('interactive_reply')
    }
  }
  // new_contact_created fires only when the webhook just auto-created the
  // contact row. first_inbound_message fires whenever this is the contact's
  // first-ever customer-sent message — a superset that also catches
  // manually-imported contacts sending for the first time. We dispatch both
  // so users can pick whichever semantic they want; an automation that
  // listens to only one trigger runs only when that trigger matches.
  if (contactOutcome.wasCreated) automationTriggers.unshift('new_contact_created')
  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')
  // Awaited — not fire-and-forget. We're inside the route's `after()`
  // block, which only keeps the function alive for promises it can see, so
  // a detached dispatch can be frozen part-way through: the log row is
  // inserted, then the steps never run. That is issue #301's failure mode
  // recurring one level down, and it's what issue #409 reported as runs
  // logging zero steps. `runAutomationsForTrigger` owns its own try/catch
  // and never throws; the `.catch` is belt-and-braces so one trigger
  // type's failure can't skip the rest of the loop.
  for (const triggerType of automationTriggers) {
    await runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
        // Only set on interactive taps; drives the interactive_reply
        // trigger's exact-id match.
        interactive_reply_id: interactiveReplyId ?? undefined,
        // Form submissions: which form (form_submitted's filter) and
        // the fields as `{{vars.<field>}}`.
        ...(flowSubmission
          ? {
              flow_id: flowSubmission.flowId ?? undefined,
              vars: submissionVars(flowSubmission.fields),
            }
          : {}),
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err))
  }

  // AI auto-reply. Runs only for plain-text inbound the deterministic
  // flow runner did NOT consume (flows win over the LLM), and only when
  // the account has enabled it. Awaited inside `after()` (same reason as
  // the webhook dispatch below); `dispatchInboundToAiReply` owns its
  // eligibility gates + try/catch and never throws.
  if (!flowConsumed && !interactiveReplyId && !flowSubmission && inboundText.trim()) {
    await dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
      // Lets the bot show "typing…" (and mark the message read) while
      // the reply is generated.
      inboundMessageId: message.id,
    })
  }

  // message.received webhook (public API). Awaited — not fire-and-forget
  // — because we're inside the route's `after()` block, which only keeps
  // the function alive for promises it can see; a detached promise could
  // be frozen before it delivers. `dispatchWebhookEvent` early-exits
  // when the account has no matching endpoint and never throws.
  // (conversation.created is emitted earlier, right after the thread is
  // opened.)
  await dispatchWebhookEvent(supabaseAdmin(), accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: message.id,
    content_type: contentType,
    text: contentText,
  })

  if (flowSubmission) {
    await dispatchWebhookEvent(supabaseAdmin(), accountId, 'form.submitted', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
      whatsapp_message_id: message.id,
      form_id: flowSubmission.flowId,
      meta_flow_id: flowSubmission.metaFlowId,
      form_name: flowSubmission.flowName,
      response: flowSubmission.fields,
    })
  }
}

async function parseMessageContent(
  message: WhatsAppMessage,
  accessToken: string,
  // Tenancy + opt-out for the media mirror. Null disables mirroring
  // entirely, which is what the account-level toggle does.
  mirror: { accountId: string } | null
): Promise<{
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null
}> {
  // getMediaUrl signature is (mediaId, accessToken) — earlier code had
  // the args swapped, so every verification hit an invalid Meta URL and
  // fell through to the catch block, leaving mediaUrl as null. That's
  // why images showed up as empty bubbles in the inbox.
  //
  // Beyond verifying, this is where inbound media gets COPIED into the
  // `chat-media` bucket (issue #466). Meta deletes media ~30 days after
  // receipt, so the `/api/whatsapp/media/<id>` proxy URL we used to
  // store is a pointer with an expiry date on it — every inbound
  // attachment silently became "Photo unavailable" a month later.
  // Mirroring stores a durable URL instead.
  //
  // The mirror is strictly best-effort. `mirrorInboundMedia` swallows
  // its own failures and returns null, and we fall back to the proxy
  // URL — a webhook that throws would have Meta retry the delivery and
  // re-run everything downstream, which is a far worse outcome than an
  // attachment that expires.
  const verifyAndBuildUrl = async (
    mediaId: string,
    fileName?: string | null
  ): Promise<string | null> => {
    try {
      const info = await getMediaUrl({ mediaId, accessToken })

      if (mirror) {
        const mirrored = await mirrorInboundMedia({
          storage: supabaseAdmin().storage,
          accountId: mirror.accountId,
          mediaId,
          downloadUrl: info.url,
          accessToken,
          mimeType: info.mimeType,
          fileSize: info.fileSize,
          fileName,
          messageTimestamp: message.timestamp,
        })
        if (mirrored) return mirrored
      }

      return `/api/whatsapp/media/${mediaId}`
    } catch (error) {
      console.error(
        `Failed to verify media ${mediaId} with Meta:`,
        error instanceof Error ? error.message : error
      )
      return null
    }
  }

  // Default shape — each case overrides only the fields it cares about.
  // Keeps the new `interactiveReplyId` field DRY across every return site.
  const empty = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
  }

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text?.body || null }

    case 'image':
      if (message.image?.id) {
        return {
          ...empty,
          contentText: message.image.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.image.id),
          mediaType: message.image.mime_type,
        }
      }
      return empty

    case 'video':
      if (message.video?.id) {
        return {
          ...empty,
          contentText: message.video.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.video.id),
          mediaType: message.video.mime_type,
        }
      }
      return empty

    case 'document':
      if (message.document?.id) {
        return {
          ...empty,
          contentText:
            message.document.caption || message.document.filename || null,
          // The sender's own filename becomes the mirrored object's
          // name, so saving the attachment yields `invoice.pdf` even
          // when a caption displaced the filename in content_text.
          mediaUrl: await verifyAndBuildUrl(
            message.document.id,
            message.document.filename
          ),
          mediaType: message.document.mime_type,
        }
      }
      return empty

    case 'audio':
      if (message.audio?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.audio.id),
          mediaType: message.audio.mime_type,
        }
      }
      return empty

    case 'sticker':
      // Stickers are images under the hood. Treat them as such so the
      // MessageBubble renders the <img>. The caller maps the DB
      // content_type to 'image' for the CHECK constraint.
      if (message.sticker?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.sticker.id),
          mediaType: message.sticker.mime_type,
        }
      }
      return empty

    case 'location':
      if (message.location) {
        const loc = message.location
        const locationText = [loc.name, loc.address, `${loc.latitude},${loc.longitude}`]
          .filter(Boolean)
          .join(' - ')
        return { ...empty, contentText: locationText }
      }
      return empty

    case 'reaction':
      return { ...empty, contentText: message.reaction?.emoji || null }

    case 'interactive': {
      // The customer tapped a reply button or a list row on a message
      // we previously sent. Meta delivers `interactive.button_reply` for
      // 3-button messages and `interactive.list_reply` for list messages.
      // Use the human-readable title as contentText so the inbox bubble
      // renders the tap legibly ("Existing customer"), and stash the
      // stable id separately so the Flows engine can route on it.
      // A completed WhatsApp Form. processMessage replaces this
      // placeholder with the resolved summary (it needs DB lookups).
      if (message.interactive?.type === 'nfm_reply') {
        return { ...empty, contentText: '[Form submitted]' }
      }
      const reply =
        message.interactive?.button_reply ?? message.interactive?.list_reply
      if (reply?.id) {
        return {
          ...empty,
          contentText: reply.title || reply.id,
          interactiveReplyId: reply.id,
        }
      }
      return { ...empty, contentText: '[Interactive reply]' }
    }

    case 'button': {
      // Quick-reply tap on a TEMPLATE message. Meta delivers these under
      // their own `button` envelope rather than `interactive` above, so
      // without this case they fell through to `default` and landed in
      // the inbox as "[Unsupported message type: button]" with a null
      // interactiveReplyId — which also meant the Flows engine and the
      // `interactive_reply` automation trigger never saw the tap, so
      // nothing chained off a broadcast reply (issue #478).
      //
      // `payload` is the stable value (the analogue of
      // `button_reply.id`); `text` is the visible label. Prefer the
      // payload for routing and the label for display, each falling
      // back to the other since a template may carry only one.
      const payload = message.button?.payload || null
      const label = message.button?.text || null
      return {
        ...empty,
        contentText: label || payload,
        interactiveReplyId: payload || label,
      }
    }

    default:
      return {
        ...empty,
        contentText: `[Unsupported message type: ${message.type}]`,
      }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processMessage. */
  wasCreated: boolean
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  phone: string,
  name: string
): Promise<ContactOutcome | null> {
  // Find an existing contact for this account by phone. The shared
  // helper pre-filters in SQL by the last-8-digit suffix (so we don't
  // pull every contact on every inbound message) then applies the
  // strict `phonesMatch` in JS on the small candidate set. The same
  // helper backs the manual contact form and CSV import, so all three
  // paths agree on what "same number" means (issue #212).
  const existingContact = await findExistingContact(
    supabaseAdmin(),
    accountId,
    phone,
  )

  if (existingContact) {
    // Update name if it changed
    if (name && name !== existingContact.name) {
      await supabaseAdmin()
        .from('contacts')
        .update({ name, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id)
    }
    return { contact: existingContact, wasCreated: false }
  }

  // Create new contact. account_id is the tenancy column;
  // user_id is the NOT NULL FK audit column (no inbound message
  // has a single "user who created" it — we attribute to the
  // WhatsApp config owner as a stable default).
  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone,
      name: name || phone,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery (or another path)
    // created this contact between our lookup and insert, and the
    // unique index (migration 022) rejected the duplicate. Re-resolve
    // the existing row instead of dropping the message.
    if (isUniqueViolation(createError)) {
      const raced = await findExistingContact(supabaseAdmin(), accountId, phone)
      if (raced) return { contact: raced, wasCreated: false }
    }
    console.error('Error creating contact:', createError)
    return null
  }

  return { contact: newContact, wasCreated: true }
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
) {
  // Look for an existing conversation in this account, oldest-first.
  //
  // We deliberately do NOT use `.single()` here. `.single()` errors on
  // *both* 0 rows and ≥2 rows, and the old code treated any error as
  // "none found" and inserted a new row. So once two conversations
  // existed for a contact (from a race — Meta retries a delivery, or a
  // batch fans out to concurrent runs), every subsequent inbound
  // message errored on the lookup and created yet another conversation,
  // snowballing into a wall of duplicate chats (issue #363).
  //
  // Ordering oldest-first and taking one row makes the lookup resolve to
  // the same canonical survivor the dedup migration (036) keeps, so any
  // pre-existing duplicates converge instead of compounding.
  const { data: existingRows, error: findError } = await supabaseAdmin()
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1)

  if (findError) {
    console.error('Error finding conversation:', findError)
    return null
  }

  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0], created: false }
  }

  // Create new conversation. Same tenancy + audit split as
  // findOrCreateContact above.
  const { data: newConv, error: createError } = await supabaseAdmin()
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery created the
    // conversation between our lookup and insert, and the unique index
    // (migration 036) rejected the duplicate. Re-resolve the winning
    // row instead of dropping the message — mirrors findOrCreateContact.
    if (isUniqueViolation(createError)) {
      const { data: raced } = await supabaseAdmin()
        .from('conversations')
        .select('*')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1)
      if (raced && raced.length > 0) {
        return { conversation: raced[0], created: false }
      }
    }
    console.error('Error creating conversation:', createError)
    return null
  }

  return { conversation: newConv, created: true }
}
