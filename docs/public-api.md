# Public API (`/api/v1`)

> Machine-readable contract: **`GET /api/v1/openapi.json`** (OpenAPI 3.1,
> no auth). This document is the prose mirror — when the two disagree,
> one of them is a bug. Scopes in the spec are derived from the same
> constants the routes use, so they cannot silently drift.

The public API lets you drive your wacrm instance from your own
scripts and automations — send messages, manage contacts, launch
broadcasts — without going through the dashboard UI.

> **Status:** stable. Authentication, scopes, rate limiting, the
> messages / contacts / conversations / broadcasts endpoints, and
> outbound event [webhooks](#webhooks) all ship now.

## Authentication

Every request authenticates with an **API key**, sent as a bearer
token:

```
Authorization: Bearer wacrm_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Keys are **account-scoped**: a key acts on exactly one account, the
one it was created in. There is no cross-account access.

### Creating a key

In the dashboard: **Settings → API keys → New API key**. Only
**admins and owners** can create keys.

1. Give the key a name (after the integration that will use it).
2. Grant the **scopes** it needs — nothing more (see below).
3. Copy the key. **The full key is shown exactly once.** wacrm
   stores only a SHA-256 hash, so it can never be shown again. If you
   lose it, revoke it and create a new one.

### Revoking a key

**Settings → API keys → Revoke.** Revocation is effective on the
key's next request. Revoked keys stay in the list as an audit trail.

## Scopes

A key can do only what its scopes allow — independent of who created
it. Grant the minimum.

| Scope                | Allows                                   |
| -------------------- | ---------------------------------------- |
| `messages:send`      | Send WhatsApp messages                   |
| `messages:read`      | Read messages and delivery status        |
| `contacts:read`      | List and read contacts                   |
| `contacts:write`     | Create and update contacts               |
| `conversations:read` | List and read conversations              |
| `broadcasts:send`    | Launch broadcast campaigns               |
| `webhooks:manage`    | Register and manage outbound webhooks    |
| `templates:manage`   | Create, update, and delete templates     |
| `forms:read`         | List WhatsApp Forms and read submissions |

A key with **no scopes** still authenticates and can call
`GET /api/v1/me` — useful for verifying a key works.

## Response envelope

Every response uses one of two shapes:

```jsonc
// success
{ "data": { /* ... */ } }

// failure
{ "error": { "code": "forbidden", "message": "This API key is missing the 'messages:send' scope" } }
```

Branch on `error.code` (stable); `error.message` is for humans and
may be reworded.

| Status | `code`         | Meaning                                          |
| ------ | -------------- | ------------------------------------------------ |
| 401    | `unauthorized` | Missing / malformed / unknown / revoked / expired key |
| 403    | `forbidden`    | Valid key, but missing the required scope        |
| 429    | `rate_limited` | Per-key rate limit exceeded                      |
| 400    | `bad_request`  | Malformed input                                  |
| 404    | `not_found`    | No such resource                                 |
| 500    | `internal`     | Server error                                     |

## Rate limits

Requests are limited **per key**: **120 requests per minute**. On a
`429`, these headers tell you when to retry:

- `Retry-After` — seconds until the window resets
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

> The limiter is in-memory and **per process**. A single-instance
> deploy (the common case for a self-hosted fork) is fine as-is. If
> you scale to multiple instances, swap the limiter for a shared
> store (Redis/Upstash) — see the note at the top of
> `src/lib/rate-limit.ts`. The limit is otherwise unenforced across
> instances.

## Endpoints

### `GET /api/v1/me`

Returns the account a key is bound to and the scopes it carries.
Requires only a valid key (no scope). Use it to verify a key works
and to discover its scopes.

```bash
curl https://your-crm.example.com/api/v1/me \
  -H "Authorization: Bearer wacrm_live_xxx"
```

```json
{
  "data": {
    "account": { "id": "…", "name": "Acme Inc" },
    "key": { "id": "…", "scopes": ["messages:send"] }
  }
}
```

### `POST /api/v1/messages`

Send a WhatsApp message to a phone number. Scope: `messages:send`. You
pass an **E.164 number**, not an internal id — the endpoint
finds-or-creates the contact + conversation, then sends.

```bash
curl -X POST https://your-crm.example.com/api/v1/messages \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "to": "+14155550123", "type": "text", "text": "Hi 👋" }'
```

`type` is `text` (default), `template`, or a media kind (`image` /
`video` / `document` / `audio`). Media needs `media_url` (and optional
`filename`); `text` doubles as the caption. `media_url` is either a
public `https` URL or an `/api/media/…` URL from one of your own
messages; the latter is sent to Meta as a signed link valid for 24
hours. `template` needs a
`template` object:

```jsonc
{
  "to": "+14155550123",
  "type": "template",
  "template": {
    "name": "order_update",
    "language": "en_US",
    "params": ["A123"]        // positional body vars, or a structured object
  },
  "reply_to_message_id": "<uuid>"   // optional; must be in the same conversation
}
```

Response (201):

```json
{
  "data": {
    "message_id": "…",
    "whatsapp_message_id": "wamid.…",
    "conversation_id": "…",
    "contact_id": "…",
    "contact_created": true
  }
}
```

`type: "interactive"` takes an `interactive_payload`: reply buttons
(`kind: "buttons"`), a list (`kind: "list"`), or a WhatsApp Form
(`kind: "flow"` — see [WhatsApp Forms](#whatsapp-forms)):

```jsonc
{
  "to": "+14155550123",
  "type": "interactive",
  "interactive_payload": {
    "kind": "flow",
    "body": "Tell us a bit about yourself",
    "flow_id": "1234567890",      // Meta's id — `meta_flow_id` from GET /api/v1/forms
    "cta": "Sign up",             // button label, ≤ 20 chars
    "screen": "DETAILS"           // optional; defaults to the form's first screen
  }
}
```

Interactive messages, forms included, only go out inside the 24-hour
customer-service window; outside it, send a template whose button opens
the form.

Domain error codes beyond the table above: `whatsapp_not_configured`
(400), `meta_error` (422 — the request reached Meta and it rejected the
send; `message` carries Meta's reason), `template_malformed` (500).

### `GET /api/v1/contacts`

List contacts, newest first. Scope: `contacts:read`. Paginated (see
[Pagination](#pagination)). Optional filters: `?search=` (matches name
or phone) and `?tag=<tagId>`.

```json
{
  "data": [
    {
      "id": "…", "phone": "+14155550123", "name": "Jane Doe",
      "email": null, "company": "Acme", "avatar_url": null,
      "tags": [{ "id": "…", "name": "vip", "color": "#3b82f6" }],
      "created_at": "…", "updated_at": "…"
    }
  ],
  "meta": { "next_cursor": "…" }
}
```

### `POST /api/v1/contacts`

Create a contact. Scope: `contacts:write`. `phone` (E.164) is required;
`name`, `email`, `company`, and `tags` (an array of tag names, created
if missing) are optional. **Find-or-create by phone:** an existing
match returns `200` with the existing contact; a new contact returns
`201`. The response body is the serialized contact (same shape as the
list rows above).

### `GET` / `PATCH /api/v1/contacts/{id}`

Read or update one contact. Scopes: `contacts:read` / `contacts:write`.
`PATCH` updates only the fields you send (`name`, `email`, `company`);
pass `tags` (an array of tag names) to replace the contact's tags. A
contact in another account returns `404`.

### `GET /api/v1/conversations`

List conversations, newest first. Scope: `conversations:read`.
Paginated. Optional filters: `?status=` (`open` / `pending` / `closed`)
and `?contact_id=`. Each conversation embeds its contact + tags.

### `GET /api/v1/conversations/{id}`

Read one conversation. Scope: `conversations:read`. `404` if it belongs
to another account.

### `GET /api/v1/conversations/{id}/messages`

List a conversation's messages, newest first. Scope: `messages:read`.
Paginated. Each message includes its `direction` (`inbound` /
`outbound`), `status` (delivery state), `whatsapp_message_id`, and
`content_*`. WhatsApp voice/video calls appear as rows with
`content_type: "call"` (`content_text` holds the human summary, e.g.
`"Call (4:32)"` or `"Missed call"`); the call's final status and duration
are not on the row. The conversation is verified to belong to your account
first (`404` otherwise).

Attachments stored by wacrm have a `media_url` of the form
`/api/media/<bucket>/<path>`, relative to your deployment. The storage
buckets are private, so fetch it from your deployment with the same
`Authorization: Bearer …` header (scope `messages:read`). The response
is a `302` redirect to a signed Supabase Storage URL that expires after
15 minutes. Media belonging to another account returns `404`.

### `POST /api/v1/broadcasts`

Launch a template broadcast to a list of recipients. Scope:
`broadcasts:send`. The broadcast + its recipient rows are persisted
immediately and the sends fan out in the background, so the call
returns fast — poll `GET /api/v1/broadcasts/{id}` for progress.

```bash
curl -X POST https://your-crm.example.com/api/v1/broadcasts \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
        "name": "July promo",
        "template_name": "promo_july",
        "template_language": "en_US",
        "recipients": [
          { "to": "+14155550123", "params": ["Jane"] },
          { "to": "+14155550124" }
        ]
      }'
```

Recipients are capped at **1000 per request** — split larger sends.
Invalid phone numbers are dropped and counted as `rejected`. Response
(202):

```json
{
  "data": {
    "broadcast_id": "…",
    "status": "sending",
    "total_recipients": 2,
    "accepted": 2,
    "rejected": 0
  }
}
```

### `GET /api/v1/broadcasts/{id}`

Broadcast status + counts. Scope: `broadcasts:send`. `status` moves
`sending` → `sent`; `delivered_count` / `read_count` keep climbing as
Meta delivery webhooks arrive. `404` for another account's broadcast.

## Pagination

Every list endpoint pages the same way. Request a page size with
`?limit=` (default 50, max 100) and read the next page with the opaque
`meta.next_cursor` from the previous response:

```
GET /api/v1/contacts?limit=50
→ { "data": [ … ], "meta": { "next_cursor": "eyJ…" } }

GET /api/v1/contacts?limit=50&cursor=eyJ…
→ { "data": [ … ], "meta": { "next_cursor": null } }   // last page
```

Cursors are keyset-based (stable under concurrent inserts). Pass the
cursor back verbatim — don't parse it. `next_cursor: null` means the
last page.

## Webhooks

Rather than polling, register an endpoint and wacrm will POST to it when
things happen in your account. **Migration required:** apply
`supabase/migrations/028_webhook_endpoints.sql`.

### Events

| Event                    | Fires when                                        |
| ------------------------ | ------------------------------------------------- |
| `message.received`       | An inbound message arrives from a contact         |
| `message.status_updated` | A message you sent changed delivery status        |
| `conversation.created`   | A new conversation is opened for a contact        |
| `form.submitted`         | A contact submits a WhatsApp Form                 |
| `call.ended`             | A WhatsApp call with a contact ended              |

### Managing endpoints

All under scope `webhooks:manage`.

- `POST /api/v1/webhooks` — register `{ "url": "https://…", "events": ["message.received"] }`. `url` must be `https://`. **The response includes `secret` exactly once** — store it to verify signatures; wacrm keeps only an encrypted copy.
- `GET /api/v1/webhooks` — list your endpoints (never returns the secret).
- `GET /api/v1/webhooks/{id}` — read one.
- `PATCH /api/v1/webhooks/{id}` — update `url`, `events`, or `is_active` (re-enabling clears the failure counter).
- `DELETE /api/v1/webhooks/{id}` — remove one.

```bash
curl -X POST https://your-crm.example.com/api/v1/webhooks \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://example.com/hooks/wacrm", "events": ["message.received"] }'
# → 201 { "data": { "id": "…", "url": "…", "events": [...], "secret": "whsec_…" } }
```

### Delivery payload

Every delivery is a POST with this envelope; `id` is a unique per-
delivery uuid you can dedupe on, and `data` varies by `event`:

```json
{
  "id": "8f3c…",
  "event": "message.received",
  "occurred_at": "2026-07-01T12:00:00.000Z",
  "account_id": "…",
  "data": { /* per-event, see below */ }
}
```

`data` by event:

```jsonc
// message.received
{ "conversation_id": "…", "contact_id": "…", "whatsapp_message_id": "wamid.…", "content_type": "text", "text": "Hi 👋" }
// conversation.created
{ "conversation_id": "…", "contact_id": "…" }
// message.status_updated
{ "whatsapp_message_id": "wamid.…", "conversation_id": "…", "status": "delivered" }
```

Headers: `X-Wacrm-Event`, `X-Wacrm-Webhook-Id`, and `X-Wacrm-Signature`.

### Verifying the signature

`X-Wacrm-Signature: t=<unix_seconds>,v1=<hex>` where `v1 =
HMAC-SHA256(secret, "${t}.${rawBody}")`. Recompute it over the **raw
request body** and compare in constant time; reject if `t` is more than
a few minutes old (replay protection).

```js
const [, t, v1] = header.match(/t=(\d+),v1=([0-9a-f]+)/);
const expected = crypto.createHmac('sha256', secret)
  .update(`${t}.${rawBody}`).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
```

### Delivery semantics

Delivery is **best-effort**: a single attempt per event with a short
timeout, and **redirects are not followed**. `message.status_updated`
covers messages wacrm stores (inbox + API sends), not broadcast-only
sends, and — because providers re-send and re-order status callbacks —
the same status may arrive more than once or out of order; **dedupe on
`id` and don't assume ordering**. Each consecutive failure increments
`failure_count`; after enough consecutive failures the endpoint is
auto-disabled (`is_active: false`) — re-enable it with `PATCH` (which
resets the counter). Durable retry-with-backoff (a delivery queue) is a
future enhancement; today, treat missed deliveries as possible and
reconcile with the read endpoints when it matters.

**Target restrictions (SSRF).** The `url` must be `https://` and must
resolve to a public address — requests to `localhost`, private/RFC1918
ranges, link-local (incl. cloud metadata `169.254.169.254`), and similar
internal targets are refused at delivery time.

## Templates

Same lifecycle the dashboard's template manager drives: submit to Meta
for approval, watch the status land, edit / re-submit, delete. All under
scope `templates:manage`.

A template body follows the dashboard's shape (see the New Template
form): `name`, `category` (`Utility`/`Marketing` — AUTHENTICATION is
refused with a pointer to Meta WhatsApp Manager), `language`
(e.g. `en_US`), `body_text` with `{{1}}`-style variables, optional
`footer_text`, optional header (`header_type`: `none` / `text` /
`image` / `video` / `document` with `header_content` or
`header_media_url`), optional `buttons` (URL / PHONE_NUMBER /
QUICK_REPLY / COPY_CODE / FLOW — a FLOW button takes `flow_id`, the
form's Meta id, and `navigate_screen`; the form must be published), and
`sample_values` for the variables.

- `GET /api/v1/templates` — list, paginated; `?search=` (name) and
  `?status=` (one of Meta's status words, e.g. `APPROVED`) filters.
- `POST /api/v1/templates` — create + submit. `201 { "data": { …"status":"PENDING" } }`.
  A Meta rejection stores the row as DRAFT with the error and returns
  `429` (Meta's 100-creates-per-hour rate limit) or `422` with the
  actionable message.
- `GET /api/v1/templates/{id}` — read one (status included).
- `PATCH /api/v1/templates/{id}` — `APPROVED` / `REJECTED` / `PAUSED`
  rows: full body replace, re-submitted to Meta, status → `PENDING`.
- `DELETE /api/v1/templates/{id}` — deletes on Meta (by name + hsm_id
  language variant) and drops the local row.

Status lifecycle note: Meta review is asynchronous. `PENDING` may take
hours to resolve; the dashboard's webhook panel will show the status
webhook from Meta, and GET reflects it after that arrives. Template
body text can't be changed without a re-review — that's Meta policy,
not an implementation detail.

```bash
curl -X POST https://your-crm.example.com/api/v1/templates \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "order_update",
    "category": "Utility",
    "language": "en_US",
    "body_text": "Hi {{1}}! Your order {{2}} ships today.",
    "sample_values": { "body": ["Jane", "A123"] }
  }'
# → 201 { "data": { "id": "…", "name": "order_update", "status": "PENDING", … } }
```

## WhatsApp Forms

WhatsApp Forms are Meta WhatsApp Flows: native multi-screen forms that
open inside the chat. Create or sync them in **Settings → WhatsApp
Forms** (needs migration `050_whatsapp_flows.sql`), then send them from
the inbox, automations, chatbot flows, template buttons — or this API.
Scope `forms:read` covers reading them:

- `GET /api/v1/forms` — list, paginated; `?status=` (`DRAFT`,
  `PUBLISHED`, `DEPRECATED`, `BLOCKED`, `THROTTLED`). Send with the
  form's `meta_flow_id`.
- `GET /api/v1/forms/{id}` — one form, with its Flow JSON `definition`.
- `GET /api/v1/forms/{id}/responses` — submissions, newest first,
  paginated; `?contact_id=` narrows to one contact.

Each submission is `{ id, form_id, meta_flow_id, contact_id,
conversation_id, whatsapp_message_id, response, created_at }`, where
`response` holds the answers keyed by the form's input names.

For a push feed, subscribe a webhook to `form.submitted`. Its `data`:

```json
{
  "conversation_id": "…",
  "contact_id": "…",
  "whatsapp_message_id": "wamid.…",
  "form_id": "…",
  "meta_flow_id": "1234567890",
  "form_name": "Sign up",
  "response": { "name": "Ada", "email": "ada@example.com" }
}
```

### Data endpoint

Forms that load data or validate answers while the customer fills them
in call a *data endpoint*. wacrm hosts it at
`/api/whatsapp/flows/endpoint/{account_id}`: generate the encryption
key in Settings → WhatsApp Forms, point the form at the endpoint, and
set a **forward URL**. wacrm verifies Meta's signature, decrypts each
request, and POSTs it to your forward URL as plain JSON:

```json
{
  "version": "3.0",
  "action": "data_exchange",
  "screen": "DETAILS",
  "data": { "postcode": "SW1A 1AA" },
  "flow_token": "wacrm_…",
  "form": { "id": "…", "meta_flow_id": "1234567890", "name": "Sign up" },
  "contact": { "id": "…", "name": "Ada", "phone": "+44…" },
  "conversation_id": "…"
}
```

It carries an `X-Wacrm-Signature` header (same scheme as outbound
webhooks, keyed with the forward secret shown once when you save the
URL). Answer within ~7 seconds with the JSON Meta expects, e.g.
`{ "screen": "CONFIRM", "data": { … } }`; wacrm encrypts it back to
Meta. Health checks (`ping`) and client error notifications are
answered for you.

## Roadmap

The public API now covers messaging, contacts, conversations,
broadcasts, outbound webhooks, template management, and WhatsApp Forms — see
[#245](https://github.com/ArnasDon/wacrm/issues/245). Future ideas
(deals/pipelines, flows, a delivery queue for webhooks) are
not yet scheduled.
