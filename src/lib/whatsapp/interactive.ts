// ============================================================
// Interactive message payload — shared shape + validation.
//
// The persisted, round-trippable representation of a WhatsApp
// interactive message (reply buttons, a list, a WhatsApp Form, or a
// "call us" button). This is the single
// source of truth used by:
//   - the inbox composer + automation "send interactive" builders,
//   - the send-message core + automation engine (send + persist),
//   - the message bubble + preview (render),
//   - quick replies (store an interactive snippet).
//
// The field names (`id`/`title`/`description` on buttons/rows) match
// `meta-api.ts`'s `InteractiveButton` / `InteractiveListRow` /
// `InteractiveListSection` on purpose, so a payload maps straight onto
// the Meta send args with no translation.
//
// `validateInteractivePayload` mirrors the throws already inside the
// meta-api senders, but returns a result object so callers (API routes,
// activation checks) can surface a clean error to the user *before* the
// network call rather than turning a bad payload into a 400 from Meta
// mid-conversation.
// ============================================================

import { INTERACTIVE_LIMITS } from './meta-api'

export interface InteractiveButton {
  /** Stable id echoed back in the webhook when tapped. */
  id: string
  /** Visible label (≤ 20 chars per Meta). */
  title: string
}

export interface InteractiveButtonsPayload {
  kind: 'buttons'
  /** Body text shown above the buttons (≤ 1024 chars). */
  body: string
  /** Optional plain-text header (≤ 60 chars). */
  header?: string
  /** Optional grey footer line (≤ 60 chars). */
  footer?: string
  /** 1–3 buttons. */
  buttons: InteractiveButton[]
}

export interface InteractiveListRow {
  /** Stable id echoed back in the webhook when selected. */
  id: string
  /** Row title (≤ 24 chars per Meta). */
  title: string
  /** Optional secondary line (≤ 72 chars). */
  description?: string
}

export interface InteractiveListSection {
  /** Optional section header shown above its rows. */
  title?: string
  rows: InteractiveListRow[]
}

export interface InteractiveListPayload {
  kind: 'list'
  body: string
  header?: string
  footer?: string
  /** Label of the tap-to-expand button on the message bubble (≤ 20 chars). */
  button_label: string
  /** 1–10 rows TOTAL across all sections. */
  sections: InteractiveListSection[]
}

/**
 * A WhatsApp Form (Meta Flow) message: body text plus a CTA button
 * that opens the form natively in WhatsApp. The submission comes back
 * on the webhook as an `nfm_reply`.
 */
export interface InteractiveFlowPayload {
  kind: 'flow'
  body: string
  header?: string
  footer?: string
  /** Meta's flow id. */
  flow_id: string
  /** Form name — display only (bubble, previews). */
  flow_name?: string
  /** Label of the button that opens the form (≤ 20 chars). */
  cta: string
  /**
   * `navigate` opens `screen` directly; `data_exchange` asks the
   * form's data endpoint for the first screen. Default `navigate`.
   */
  flow_action?: 'navigate' | 'data_exchange'
  /** Screen to open for `navigate`. Resolved from the form's
   *  definition at send time when omitted. */
  screen?: string
  /** Initial data handed to the opening screen (`navigate` only). */
  data?: Record<string, unknown>
  /** Send an unpublished (DRAFT) form — testing only. */
  mode?: 'draft' | 'published'
  /**
   * Opaque correlation id Meta echoes back on submission. Minted by
   * the sender at send time and persisted with the message; callers
   * never need to set it.
   */
  flow_token?: string
}

/**
 * "Call us" button (Meta interactive type `voice_call`). Tapping it
 * starts a WhatsApp call from the customer to the business, which rings
 * in the browser like any inbound call. Customer-initiated, so it works
 * where Meta blocks business-initiated calls (e.g. Nigeria). Meta allows
 * no header or footer on this type.
 */
export interface InteractiveCallPayload {
  kind: 'call'
  body: string
  header?: undefined
  footer?: undefined
  /** Button label, ≤ 20 chars. Meta's default is "Call Now". */
  display_text?: string
  /** How long the button stays usable, 1–43200 minutes. Meta's default is 7 days. */
  ttl_minutes?: number
}

export const CALL_BUTTON_LIMITS = {
  displayTextMaxLength: 20,
  ttlMinutesMin: 1,
  ttlMinutesMax: 43_200,
} as const

export type InteractiveMessagePayload =
  | InteractiveButtonsPayload
  | InteractiveListPayload
  | InteractiveFlowPayload
  | InteractiveCallPayload

export type InteractiveValidation =
  | { ok: true }
  | { ok: false; error: string }

function ok(): InteractiveValidation {
  return { ok: true }
}
function fail(error: string): InteractiveValidation {
  return { ok: false, error }
}

function validateHeaderFooter(
  header: string | undefined,
  footer: string | undefined,
): InteractiveValidation {
  if (header && header.length > INTERACTIVE_LIMITS.headerTextMaxLength) {
    return fail(
      `Header exceeds the ${INTERACTIVE_LIMITS.headerTextMaxLength}-character limit.`,
    )
  }
  if (footer && footer.length > INTERACTIVE_LIMITS.footerMaxLength) {
    return fail(
      `Footer exceeds the ${INTERACTIVE_LIMITS.footerMaxLength}-character limit.`,
    )
  }
  return ok()
}

/**
 * Validate an interactive payload against Meta's hard limits + our
 * structural rules (non-empty ids/titles, unique ids). Returns a result
 * object rather than throwing so API routes can map it to a 400 with a
 * user-facing message.
 *
 * `unknown` in, narrowed here, so it's safe to call straight on a parsed
 * request body.
 */
export function validateInteractivePayload(
  payload: unknown,
): InteractiveValidation {
  if (!payload || typeof payload !== 'object') {
    return fail('Interactive message payload is required.')
  }
  const p = payload as Partial<InteractiveMessagePayload>

  if (typeof p.body !== 'string' || p.body.trim() === '') {
    return fail('Interactive message body text is required.')
  }
  if (p.body.length > INTERACTIVE_LIMITS.bodyMaxLength) {
    return fail(
      `Body text exceeds the ${INTERACTIVE_LIMITS.bodyMaxLength}-character limit.`,
    )
  }
  const hf = validateHeaderFooter(p.header, p.footer)
  if (!hf.ok) return hf

  if (p.kind === 'buttons') {
    const buttons = (p as InteractiveButtonsPayload).buttons
    if (!Array.isArray(buttons) || buttons.length < 1) {
      return fail('Add at least one reply button.')
    }
    if (buttons.length > INTERACTIVE_LIMITS.maxButtons) {
      return fail(
        `A reply-button message allows at most ${INTERACTIVE_LIMITS.maxButtons} buttons.`,
      )
    }
    const seen = new Set<string>()
    for (const b of buttons) {
      if (!b || typeof b.id !== 'string' || b.id.trim() === '') {
        return fail('Every button needs an id.')
      }
      if (seen.has(b.id)) {
        return fail(`Duplicate button id "${b.id}".`)
      }
      seen.add(b.id)
      if (typeof b.title !== 'string' || b.title.trim() === '') {
        return fail('Every button needs a label.')
      }
      if (b.title.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
        return fail(
          `Button label "${b.title}" exceeds the ${INTERACTIVE_LIMITS.buttonTitleMaxLength}-character limit.`,
        )
      }
    }
    return ok()
  }

  if (p.kind === 'list') {
    const list = p as InteractiveListPayload
    if (
      typeof list.button_label !== 'string' ||
      list.button_label.trim() === ''
    ) {
      return fail('The list needs a button label.')
    }
    if (list.button_label.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
      return fail(
        `List button label exceeds the ${INTERACTIVE_LIMITS.buttonTitleMaxLength}-character limit.`,
      )
    }
    if (!Array.isArray(list.sections) || list.sections.length < 1) {
      return fail('Add at least one list section.')
    }
    if (list.sections.length > INTERACTIVE_LIMITS.maxListSections) {
      return fail(
        `A list allows at most ${INTERACTIVE_LIMITS.maxListSections} sections.`,
      )
    }
    const seen = new Set<string>()
    let total = 0
    for (const section of list.sections) {
      if (!section || !Array.isArray(section.rows)) {
        return fail('Every list section needs rows.')
      }
      for (const row of section.rows) {
        total++
        if (!row || typeof row.id !== 'string' || row.id.trim() === '') {
          return fail('Every list row needs an id.')
        }
        if (seen.has(row.id)) {
          return fail(`Duplicate list row id "${row.id}".`)
        }
        seen.add(row.id)
        if (typeof row.title !== 'string' || row.title.trim() === '') {
          return fail('Every list row needs a title.')
        }
        if (row.title.length > INTERACTIVE_LIMITS.listRowTitleMaxLength) {
          return fail(
            `List row title "${row.title}" exceeds the ${INTERACTIVE_LIMITS.listRowTitleMaxLength}-character limit.`,
          )
        }
        if (
          row.description &&
          row.description.length >
            INTERACTIVE_LIMITS.listRowDescriptionMaxLength
        ) {
          return fail(
            `List row description exceeds the ${INTERACTIVE_LIMITS.listRowDescriptionMaxLength}-character limit.`,
          )
        }
      }
    }
    if (total < 1) return fail('Add at least one list row.')
    if (total > INTERACTIVE_LIMITS.maxListRowsTotal) {
      return fail(
        `A list allows at most ${INTERACTIVE_LIMITS.maxListRowsTotal} rows in total.`,
      )
    }
    return ok()
  }

  if (p.kind === 'flow') {
    const flow = p as InteractiveFlowPayload
    if (typeof flow.flow_id !== 'string' || flow.flow_id.trim() === '') {
      return fail('Choose a form to send.')
    }
    if (typeof flow.cta !== 'string' || flow.cta.trim() === '') {
      return fail('The form needs a button label.')
    }
    if (flow.cta.length > INTERACTIVE_LIMITS.flowCtaMaxLength) {
      return fail(
        `Form button label exceeds the ${INTERACTIVE_LIMITS.flowCtaMaxLength}-character limit.`,
      )
    }
    if (
      flow.flow_action !== undefined &&
      flow.flow_action !== 'navigate' &&
      flow.flow_action !== 'data_exchange'
    ) {
      return fail('Form action must be "navigate" or "data_exchange".')
    }
    if (flow.screen !== undefined && typeof flow.screen !== 'string') {
      return fail('Form screen must be a string.')
    }
    if (
      flow.data !== undefined &&
      (flow.data === null || typeof flow.data !== 'object' || Array.isArray(flow.data))
    ) {
      return fail('Form data must be an object.')
    }
    if (flow.mode !== undefined && flow.mode !== 'draft' && flow.mode !== 'published') {
      return fail('Form mode must be "draft" or "published".')
    }
    return ok()
  }

  if (p.kind === 'call') {
    const call = p as InteractiveCallPayload
    if (call.header || call.footer) {
      return fail('A call button message cannot have a header or footer.')
    }
    if (call.display_text !== undefined) {
      if (typeof call.display_text !== 'string' || call.display_text.trim() === '') {
        return fail('The call button needs a label.')
      }
      if (call.display_text.length > CALL_BUTTON_LIMITS.displayTextMaxLength) {
        return fail(
          `Call button label exceeds the ${CALL_BUTTON_LIMITS.displayTextMaxLength}-character limit.`,
        )
      }
    }
    if (
      call.ttl_minutes !== undefined &&
      (!Number.isInteger(call.ttl_minutes) ||
        call.ttl_minutes < CALL_BUTTON_LIMITS.ttlMinutesMin ||
        call.ttl_minutes > CALL_BUTTON_LIMITS.ttlMinutesMax)
    ) {
      return fail(
        `Call button expiry must be a whole number of minutes between ${CALL_BUTTON_LIMITS.ttlMinutesMin} and ${CALL_BUTTON_LIMITS.ttlMinutesMax}.`,
      )
    }
    return ok()
  }

  return fail('Interactive message must be reply buttons, a list, a form or a call button.')
}

/**
 * Short single-line summary used for `conversations.last_message_text`
 * and quick-reply list rows — the body, trimmed, or a sensible fallback.
 */
export function interactivePayloadPreviewText(
  payload: InteractiveMessagePayload,
): string {
  const body = payload.body?.trim()
  if (body) return body
  if (payload.kind === 'flow') return '[form]'
  if (payload.kind === 'call') return '[call button]'
  return payload.kind === 'buttons' ? '[buttons]' : '[list]'
}
