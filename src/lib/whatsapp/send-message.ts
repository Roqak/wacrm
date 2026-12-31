// ============================================================
// Outbound message send — the core that both the dashboard's
// `/api/whatsapp/send` route and the public `/api/v1/messages`
// endpoint call.
//
// Given a conversation and message params, this:
//   1. validates the params for the message type,
//   2. loads the conversation + contact + WhatsApp config,
//   3. sends to Meta (with phone-variant retry + contact auto-fix),
//   4. persists the message + updates the conversation,
//   5. pauses any active Flow run for the contact (agent stepped in).
//
// It is transport-agnostic: it takes a `SupabaseClient` and an
// `accountId` and throws `SendMessageError` on failure. The callers
// own auth, rate-limiting, body parsing, and mapping the error to
// their respective response shapes (internal `{ error }` vs the v1
// envelope). Behaviour is identical to the original inline route —
// this is a straight extraction so the public endpoint can reuse it
// without duplicating ~250 lines of Meta plumbing.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  sendTextMessage,
  sendTemplateMessage,
  sendMediaMessage,
  sendInteractiveButtons,
  sendInteractiveList,
  sendInteractiveFlow,
  sendInteractiveCall,
  type MediaKind,
} from '@/lib/whatsapp/meta-api';
import {
  findLocalFlow,
  FlowSendError,
  mintFlowToken,
  prepareFlowPayload,
  recordFlowToken,
  templateFlowButton,
  type FlowTokenSource,
  type LocalFlowRef,
} from '@/lib/whatsapp/wa-flows/send';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';
import {
  validateInteractivePayload,
  interactivePayloadPreviewText,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  sanitizePhoneForMeta,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';
import { metaErrorCode } from '@/lib/whatsapp/meta-error-code';
import type { MessageTemplate } from '@/types';
import {
  resolveTemplateRow,
  templateBodyParams,
  templateContentText,
} from '@/lib/whatsapp/template-body';

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;
export const VALID_MESSAGE_TYPES = [
  'text',
  'template',
  'interactive',
  ...MEDIA_KINDS,
] as const;

/**
 * Typed failure with a machine `code` and a suggested HTTP `status`.
 * Callers map it to their own response shape (`toErrorResponse` for
 * the dashboard route, the v1 envelope for the public endpoint).
 */
export class SendMessageError extends Error {
  readonly code: string;
  readonly status: number;
  /** Set when Meta rejected the send and it was saved as a `failed`
   *  row (see `persistFailure`), so the caller can point at it. */
  failedMessageId?: string;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'SendMessageError';
    this.code = code;
    this.status = status;
  }
}

/**
 * The original send parameters, stored on `messages.send_request`
 * (migration 066) so a failed send can be retried exactly. The
 * conversation and sender are deliberately absent: a retry always
 * targets the failed row's own conversation, sent by whoever retries.
 */
export interface StoredSendRequest {
  messageType: string;
  contentText: string | null;
  mediaUrl: string | null;
  filename: string | null;
  templateName: string | null;
  templateLanguage: string | null;
  templateParams: string[] | null;
  templateMessageParams: unknown;
  interactivePayload: InteractiveMessagePayload | null;
  replyToMessageId: string | null;
}

/**
 * Read a stored `send_request` back into send params. Returns null for
 * anything that isn't one (older rows, hand-written junk). The send
 * core re-validates everything, so this only checks the shape.
 */
export function sendParamsFromStored(
  raw: unknown
): Omit<SendMessageParams, 'conversationId'> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.messageType !== 'string' || !r.messageType) return null;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const templateParams = Array.isArray(r.templateParams)
    ? r.templateParams.filter((v): v is string => typeof v === 'string')
    : undefined;
  const interactive =
    r.interactivePayload && typeof r.interactivePayload === 'object'
      ? (r.interactivePayload as InteractiveMessagePayload)
      : null;
  return {
    messageType: r.messageType,
    contentText: str(r.contentText),
    mediaUrl: str(r.mediaUrl),
    filename: str(r.filename),
    templateName: str(r.templateName),
    templateLanguage: str(r.templateLanguage),
    templateParams,
    templateMessageParams: r.templateMessageParams ?? undefined,
    interactivePayload: interactive,
    replyToMessageId: str(r.replyToMessageId),
  };
}

export { metaErrorCode } from '@/lib/whatsapp/meta-error-code';

export interface SendMessageParams {
  conversationId: string;
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  filename?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  /** Legacy positional body params (only used if messageParams.body unset). */
  templateParams?: string[];
  /** Structured template params (header/body/buttons). */
  templateMessageParams?: unknown;
  /** Structured payload for `messageType === 'interactive'`. */
  interactivePayload?: InteractiveMessagePayload | null;
  replyToMessageId?: string | null;
  /**
   * `auth.uid()` of the teammate who sent this, persisted to
   * `messages.sender_id` so the thread can say who said what on a
   * shared number. Omit for senders that aren't a person: the public
   * API authenticates an API key rather than a user, and the bot /
   * automation paths are already identified by `sender_type`.
   *
   * Null is therefore a real value, not a gap to backfill — it means
   * "not attributable to a member", which the UI renders as an
   * unlabelled bubble.
   */
  senderId?: string | null;
  /**
   * Who is sending, for WhatsApp Form token bookkeeping
   * (`whatsapp_flow_tokens.source`). Defaults to `inbox`; the public
   * API passes `api`.
   */
  source?: FlowTokenSource;
  /**
   * When Meta rejects the send, save it as a `failed` message (with the
   * reason and its `send_request`) so it stays in the thread and can be
   * retried. The inbox sets this; the public API doesn't, since its
   * callers get the error back and retry themselves.
   */
  persistFailure?: boolean;
}

export interface SendMessageResult {
  /** Our `messages.id` (the persisted row). */
  messageId: string;
  /** Meta's `wamid` for the delivered message. */
  whatsappMessageId: string;
}

/**
 * Send a message in an existing conversation and persist it.
 *
 * `db` may be an RLS-scoped user client (dashboard) or the service-
 * role client (public API) — every query is filtered by `accountId`
 * either way, so tenancy holds regardless of which client is passed.
 */
/**
 * Validate the message-shape params (type, required content, caption
 * cap) independently of any DB state, throwing `SendMessageError` on a
 * bad payload. Exported so a caller can reject a malformed request
 * *before* it finds-or-creates a contact/conversation — otherwise an
 * invalid payload leaves an orphan empty conversation behind. The send
 * core calls this too, so validation can't be skipped.
 */
export function validateSendMessageParams(params: {
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  templateName?: string | null;
  interactivePayload?: InteractiveMessagePayload | null;
}): void {
  const { messageType, contentText, mediaUrl, templateName, interactivePayload } =
    params;

  if (!messageType) {
    throw new SendMessageError('bad_request', 'message_type is required', 400);
  }

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  if (!(VALID_MESSAGE_TYPES as readonly string[]).includes(messageType)) {
    throw new SendMessageError(
      'bad_request',
      `Unsupported message_type "${messageType}"`,
      400
    );
  }

  if (messageType === 'text' && !contentText) {
    throw new SendMessageError(
      'bad_request',
      'content_text is required for text messages',
      400
    );
  }

  if (messageType === 'template' && !templateName) {
    throw new SendMessageError(
      'bad_request',
      'template_name is required for template messages',
      400
    );
  }

  // Interactive: validate the full structured payload against Meta's
  // limits up front so a bad payload 400s before we touch Meta.
  if (messageType === 'interactive') {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      throw new SendMessageError('bad_request', result.error, 400);
    }
  }

  if (isMediaKind && !mediaUrl) {
    throw new SendMessageError(
      'bad_request',
      `media_url is required for ${messageType} messages`,
      400
    );
  }

  // Meta caps media captions at 1024 chars (audio carries none).
  if (
    isMediaKind &&
    messageType !== 'audio' &&
    typeof contentText === 'string' &&
    contentText.length > 1024
  ) {
    throw new SendMessageError(
      'bad_request',
      'Caption exceeds the 1024-character limit',
      400
    );
  }
}

export async function sendMessageToConversation(
  db: SupabaseClient,
  accountId: string,
  params: SendMessageParams
): Promise<SendMessageResult> {
  const {
    conversationId,
    messageType,
    contentText,
    mediaUrl,
    filename,
    templateName,
    templateLanguage,
    templateParams,
    templateMessageParams,
    replyToMessageId,
    senderId,
    source = 'inbox',
    persistFailure = false,
  } = params;
  let { interactivePayload } = params;

  // Captured before anything below rewrites the payload (a WhatsApp
  // Form gets a freshly minted flow_token), so a retry mints its own.
  const sendRequest: StoredSendRequest = {
    messageType,
    contentText: contentText ?? null,
    mediaUrl: mediaUrl ?? null,
    filename: filename ?? null,
    templateName: templateName ?? null,
    templateLanguage: templateLanguage ?? null,
    templateParams: templateParams ?? null,
    templateMessageParams: templateMessageParams ?? null,
    interactivePayload: params.interactivePayload ?? null,
    replyToMessageId: replyToMessageId ?? null,
  };

  if (!conversationId) {
    throw new SendMessageError(
      'bad_request',
      'conversation_id is required',
      400
    );
  }

  validateSendMessageParams({
    messageType,
    contentText,
    mediaUrl,
    templateName,
    interactivePayload,
  });

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  // Conversation + contact, account-scoped.
  const { data: conversation, error: convError } = await db
    .from('conversations')
    .select('*, contact:contacts(*)')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .single();

  if (convError || !conversation) {
    throw new SendMessageError('not_found', 'Conversation not found', 404);
  }

  const contact = conversation.contact;
  if (!contact?.phone) {
    throw new SendMessageError(
      'bad_request',
      'Contact phone number not found',
      400
    );
  }

  const sanitizedPhone = sanitizePhoneForMeta(contact.phone);
  if (!isValidE164(sanitizedPhone)) {
    throw new SendMessageError(
      'bad_request',
      'Invalid phone number format',
      400
    );
  }

  // WhatsApp config, account-scoped.
  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();

  if (configError || !config) {
    throw new SendMessageError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }

  const accessToken = decrypt(config.access_token);

  // Self-heal legacy CBC ciphertexts. Fire-and-forget; idempotent.
  if (isLegacyFormat(config.access_token)) {
    void supabaseAdmin()
      .from('whatsapp_config')
      .update({ access_token: encrypt(accessToken) })
      .eq('id', config.id)
      .then(({ error }: { error: { message: string } | null }) => {
        if (error) {
          console.warn(
            '[send-message] access_token GCM upgrade failed:',
            error.message
          );
        }
      });
  }

  // Resolve the reply target to its Meta message_id. The parent must
  // belong to this same conversation — otherwise a caller could quote
  // messages they can't see by guessing UUIDs.
  let contextMessageId: string | undefined;
  if (replyToMessageId) {
    const { data: parent, error: parentError } = await db
      .from('messages')
      .select('message_id, conversation_id')
      .eq('id', replyToMessageId)
      .eq('conversation_id', conversationId)
      .maybeSingle();

    if (parentError || !parent) {
      throw new SendMessageError(
        'bad_request',
        'reply_to_message_id not found in this conversation',
        400
      );
    }
    if (!parent.message_id) {
      console.warn(
        '[send-message] reply target has no Meta message_id; sending without context'
      );
    } else {
      contextMessageId = parent.message_id;
    }
  }

  // Template row — needed for the send-builder's header + button
  // components AND for the body we persist. The lookup tolerates the
  // en / en_US split so a caller that omits the language still resolves
  // a row (see resolveTemplateRow).
  let templateRow: MessageTemplate | null = null;
  let sendLanguage = templateLanguage || 'en_US';
  if (messageType === 'template' && templateName) {
    const resolved = await resolveTemplateRow(
      db,
      accountId,
      templateName,
      templateLanguage
    );
    if (resolved.malformed) {
      throw new SendMessageError(
        'template_malformed',
        'Template row is malformed locally — run "Sync from Meta" in Settings to repair it.',
        500
      );
    }
    templateRow = resolved.row;
    sendLanguage = resolved.language;
  }

  // WhatsApp Form: mint the flow_token and resolve the opening screen
  // before the send, so the persisted payload is exactly what Meta got.
  let sentFlow: LocalFlowRef | null = null;
  if (messageType === 'interactive' && interactivePayload?.kind === 'flow') {
    try {
      const prepared = await prepareFlowPayload(db, {
        accountId,
        payload: interactivePayload,
        accessToken,
      });
      interactivePayload = prepared.payload;
      sentFlow = prepared.localFlow;
    } catch (err) {
      if (err instanceof FlowSendError) {
        throw new SendMessageError('bad_request', err.message, 400);
      }
      throw err;
    }
  }

  // A template with a WhatsApp Form button: mint a token so the
  // submission maps back to this contact + conversation.
  const templateFlow =
    messageType === 'template' ? templateFlowButton(templateRow) : null;
  const templateFlowToken = templateFlow ? mintFlowToken() : undefined;
  const templateSendParams =
    templateFlowToken
      ? {
          ...((templateMessageParams as SendTimeParams | undefined) ?? {}),
          flowToken: templateFlowToken,
        }
      : (templateMessageParams as SendTimeParams | undefined);

  // The text we persist (computed before the send so a rejected send
  // can be saved with the same body).
  // Interactive messages persist the body as content_text (so the
  // conversation-list preview reads sensibly) plus the full structured
  // payload so the thread can re-render the buttons / rows.
  //
  // Templates persist the *substituted* body. The composer pre-renders
  // and posts it as contentText; every other caller (the public API,
  // most importantly) sends none, and storing null there left the
  // Inbox rendering an empty bubble — issue #483.
  const persistedText =
    messageType === 'interactive'
      ? interactivePayload!.body
      : messageType === 'template'
        ? templateContentText(
            templateRow,
            templateBodyParams(templateParams, templateMessageParams),
            contentText
          )
        : (contentText ?? null);

  const attempt = async (phone: string): Promise<string> => {
    if (messageType === 'template') {
      const result = await sendTemplateMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        accountId,
        templateName: templateName!,
        language: sendLanguage,
        template: templateRow ?? undefined,
        messageParams: templateSendParams,
        params: templateParams || [],
        contextMessageId,
      });
      return result.messageId;
    }
    if (isMediaKind) {
      const result = await sendMediaMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        accountId,
        kind: messageType as MediaKind,
        link: mediaUrl!,
        caption: contentText || undefined,
        filename: filename || undefined,
        contextMessageId,
      });
      return result.messageId;
    }
    if (messageType === 'interactive') {
      const p = interactivePayload!;
      if (p.kind === 'flow') {
        const result = await sendInteractiveFlow({
          phoneNumberId: config.phone_number_id,
          accessToken,
          to: phone,
          bodyText: p.body,
          headerText: p.header || undefined,
          footerText: p.footer || undefined,
          flowId: p.flow_id,
          flowCta: p.cta,
          flowToken: p.flow_token!,
          flowAction: p.flow_action,
          screen: p.screen,
          data: p.data,
          mode: p.mode,
          contextMessageId,
        });
        return result.messageId;
      }
      if (p.kind === 'buttons') {
        const result = await sendInteractiveButtons({
          phoneNumberId: config.phone_number_id,
          accessToken,
          to: phone,
          bodyText: p.body,
          headerText: p.header || undefined,
          footerText: p.footer || undefined,
          buttons: p.buttons,
          contextMessageId,
        });
        return result.messageId;
      }
      if (p.kind === 'call') {
        const result = await sendInteractiveCall({
          phoneNumberId: config.phone_number_id,
          accessToken,
          to: phone,
          bodyText: p.body,
          displayText: p.display_text || undefined,
          ttlMinutes: p.ttl_minutes,
          contextMessageId,
        });
        return result.messageId;
      }
      const result = await sendInteractiveList({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        bodyText: p.body,
        buttonLabel: p.button_label,
        headerText: p.header || undefined,
        footerText: p.footer || undefined,
        sections: p.sections,
        contextMessageId,
      });
      return result.messageId;
    }
    const result = await sendTextMessage({
      phoneNumberId: config.phone_number_id,
      accessToken,
      to: phone,
      text: contentText!,
      contextMessageId,
    });
    return result.messageId;
  };

  // Send via Meta — retry across phone-number variants if Meta rejects
  // with "recipient not in allowed list"; persist a working variant
  // back to the contact so the next send goes straight through.
  let waMessageId = '';
  let workingPhone = sanitizedPhone;
  try {
    const variants = phoneVariants(sanitizedPhone);
    let lastError: unknown = null;

    for (const variant of variants) {
      try {
        waMessageId = await attempt(variant);
        workingPhone = variant;
        lastError = null;
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isRecipientNotAllowedError(message)) {
          throw err;
        }
        lastError = err;
        console.warn(
          `[send-message] variant "${variant}" rejected by Meta, trying next…`
        );
      }
    }

    if (lastError) throw lastError;
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Unknown Meta API error';
    console.error('[send-message] Meta send failed for all variants:', message);
    const sendError = new SendMessageError(
      'meta_error',
      `Meta API error: ${message}`,
      502
    );
    if (persistFailure) {
      // Keep the message in the thread as failed, with Meta's reason, so
      // it can be retried instead of vanishing with the optimistic bubble.
      const { data: failedRow, error: failedErr } = await db
        .from('messages')
        .insert({
          conversation_id: conversationId,
          sender_type: 'agent',
          sender_id: senderId ?? null,
          content_type: messageType,
          content_text: persistedText,
          media_url: mediaUrl || null,
          template_name: templateName || null,
          interactive_payload:
            messageType === 'interactive' ? sendRequest.interactivePayload : null,
          status: 'failed',
          error_code: metaErrorCode(message),
          error_title: message.slice(0, 1000),
          reply_to_message_id: replyToMessageId || null,
          send_request: sendRequest,
        })
        .select('id')
        .single();
      if (failedErr || !failedRow) {
        console.error(
          '[send-message] could not save the failed message:',
          failedErr?.message
        );
      } else {
        sendError.failedMessageId = failedRow.id as string;
      }
    }
    throw sendError;
  }

  if (templateFlow && templateFlowToken) {
    const localFlow = await findLocalFlow(db, accountId, templateFlow.flow_id);
    await recordFlowToken(supabaseAdmin(), {
      token: templateFlowToken,
      accountId,
      flowId: localFlow?.id ?? null,
      metaFlowId: templateFlow.flow_id,
      contactId: contact.id,
      conversationId,
      source: source === 'api' ? 'api' : 'template',
      waMessageId,
    });
  }

  if (interactivePayload?.kind === 'flow' && interactivePayload.flow_token) {
    // Service-role: token rows are server-only (no member INSERT grant).
    await recordFlowToken(supabaseAdmin(), {
      token: interactivePayload.flow_token,
      accountId,
      flowId: sentFlow?.id ?? null,
      metaFlowId: interactivePayload.flow_id,
      contactId: contact.id,
      conversationId,
      source,
      waMessageId,
    });
  }

  if (workingPhone !== sanitizedPhone) {
    console.log(
      `[send-message] Auto-corrected contact phone: ${sanitizedPhone} → ${workingPhone}`
    );
    await db
      .from('contacts')
      .update({ phone: workingPhone })
      .eq('id', contact.id)
      .eq('account_id', accountId);
  }

  const { data: messageRecord, error: msgError } = await db
    .from('messages')
    .insert({
      conversation_id: conversationId,
      sender_type: 'agent',
      sender_id: senderId ?? null,
      content_type: messageType,
      content_text: persistedText,
      media_url: mediaUrl || null,
      template_name: templateName || null,
      interactive_payload:
        messageType === 'interactive' ? interactivePayload : null,
      message_id: waMessageId,
      status: 'sent',
      reply_to_message_id: replyToMessageId || null,
      send_request: sendRequest,
    })
    .select()
    .single();

  if (msgError) {
    console.error('[send-message] error inserting sent message:', msgError);
    throw new SendMessageError(
      'db_error',
      `Message sent to Meta but failed to save to DB: ${msgError.message}`,
      500
    );
  }

  await applyPendingMessageStatuses(supabaseAdmin(), accountId, waMessageId);

  const lastMessageText =
    messageType === 'interactive'
      ? interactivePayloadPreviewText(interactivePayload!)
      : persistedText || `[${messageType}]`;

  await db
    .from('conversations')
    .update({
      last_message_text: lastMessageText,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversationId)
    .eq('account_id', accountId);

  // Pause any active Flow run for this contact — the agent stepping in
  // is the strongest "yield, human is here" signal. Best-effort.
  try {
    const { error: pauseErr } = await supabaseAdmin()
      .from('flow_runs')
      .update({
        status: 'paused_by_agent',
        ended_at: new Date().toISOString(),
        end_reason: 'agent_replied',
      })
      .eq('account_id', accountId)
      .eq('contact_id', contact.id)
      .eq('status', 'active');
    if (pauseErr) {
      console.error('[flows] pause-on-agent-send failed:', pauseErr.message);
    }
  } catch (err) {
    console.error(
      '[flows] pause-on-agent-send threw:',
      err instanceof Error ? err.message : err
    );
  }

  return { messageId: messageRecord.id, whatsappMessageId: waMessageId };
}
