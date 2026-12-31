# Changelog

User-visible changes in `wacrm`. Self-hosters: when pulling an update,
check this file for any **migration required** notes and apply the
matching SQL files from `supabase/migrations/` against your Supabase
project before restarting the app.

Versions follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Pre-1.0, `MINOR` bumps cover new modules; `PATCH` bumps cover bug fixes
and polish.

## [Unreleased]

**Retry failed messages.** **Migration required:**
`066_message_send_request.sql`. Apply it before deploying, because
every inbox send now writes the new column.

- A message Meta rejects is now saved in the thread as **Not sent**,
  with Meta's reason. Before this it only lived in the browser and
  disappeared on reload or when the next message arrived.
- Sends that fail later (reported by Meta's status webhook) show the
  reason too.
- Failed messages you or a teammate sent from the inbox have a
  **Retry** button. It re-sends exactly what was sent, template
  variables included. The resent copy appears at the bottom of the
  thread and the failed copy is removed.
- If more than 24 hours have passed since the customer last wrote, the
  note says to send a template instead.
- Messages that failed before this update can't be retried. Send them
  again from the composer.
- Failed sends no longer count as replies in AI auto-reply context or
  in the dashboard's sent and response-time stats.

**Inbox improvements** (ported from upstream):

- **Clickable links.** Web links (`https://…` or `www.…`) in message
  text, captions and interactive replies open in a new tab.
- **Browser notifications.** Turn them on in **Settings → Your profile**.
  You get a desktop notification for each new customer message in your
  active business, unless you are already looking at that conversation.
  Clicking it opens the conversation.
- **Start a conversation.** The inbox has a **New message** button.
  Pick an existing contact: if you already have a conversation with them
  it opens, otherwise you send an approved template to start one.
- **AI typing indicator.** While the AI auto-reply is generating an
  answer, the customer sees "typing…" and their message is marked read.
  It is best-effort: if it fails, the reply still goes out.

**"Ask customer to call" button.** The inbox composer's **+** menu has
**Ask customer to call**. It sends the customer a WhatsApp message with
a call button (label and expiry editable). When they tap it, they call
your business number on WhatsApp and it rings in the dashboard like any
incoming call. It is customer-initiated, so it works in countries where
Meta does not allow businesses to call customers, such as Nigeria. It
needs an open 24-hour conversation window and Calling enabled on the
number. It is also available as `kind: "call"` on interactive messages
in the public API, and in the interactive builder used by quick replies.

**Private media storage.** Uploaded files (chat attachments, inbound
media copies, template header samples, flow media, avatars) are no
longer reachable by public link. The `avatars`, `flow-media` and
`chat-media` buckets are private. Files are served through
`/api/media/<bucket>/<path>`, which checks that the viewer belongs to
the business that owns the file (or, for avatars, any business the
person is a member of) and redirects to a 15-minute signed URL. Sends
to Meta use a 24-hour signed URL created on the server. The branding
logo is a typed URL, not a stored file, so it stays public.

> **Migration required:** apply `065_private_storage_buckets.sql`
> **after** deploying this version. It makes the buckets private and
> rewrites stored public links to the `/api/media` form. Applied before
> the deploy, images would break until the new code is live. API
> clients reading `media_url` now receive the relative `/api/media/...`
> link, which is fetched with the same API key (`messages:read`).

**Choose the call ringtone.** Settings → Appearance → Sound now has an
**Incoming call ringtone** picker: Classic (the previous sound), Phone,
Marimba, Digital, Gentle, or Silent. Picking one plays it. The choice is
saved per device, like the message sound, and applies to the next call
without a reload.
You can also **upload your own** ringtone (MP3, WAV, OGG or M4A, up to
5 MB). The file stays in that browser (IndexedDB) and is never sent to
the server. It loops while a call rings and is volume-levelled to match
the built-in tones. If the file is removed or can't be played, ringing
falls back to Classic.

**Security fixes ported from upstream.** A batch of upstream security
fixes, adapted to multi-business membership (`account_members`).
Highlights:
- Service-role writes, automations, flows, templates, tags and
  broadcasts are scoped to the caller's or the webhook's account.
- Each webhook delivery is bound to the business whose Meta app
  signed it.
- The Meta token is only sent to Meta media hosts.
- User-supplied URLs are pinned to the address that was validated,
  and replies from outside servers are size-capped.
- Message rows are agent-insert-only.
- Linked rows (conversation/deal → contact, tags, custom values,
  replies) must stay in one account.
- Automation step cycles are refused.
- A demoted or removed admin's open invitations, webhooks and API keys
  are stopped. Switching the active business doesn't trigger this.
- Dependencies are bumped (`npm audit --omit=dev` is clean).

> **Migration required:** apply, in order,
> `054_storage_scoped_select.sql` through `064_former_admin_access.sql`.
> - `063_same_account_row_links.sql` stops without changing anything if
>   a conversation points at another account's contact. Its error hint
>   gives the query to find them.
> - `064` raises a WARNING listing still-working API keys whose maker
>   is no longer an admin. Review them.
>
> **Behaviour change:** an OpenAI-compatible AI base URL that resolves to
> a private or loopback address (e.g. a local Ollama) is now refused
> unless the server sets `AI_ALLOW_PRIVATE_BASE_URL=true`.

**WhatsApp call tracking.** Inbound and outbound WhatsApp voice/video
calls are now logged to the CRM: the conversation timeline shows each
terminated call as an entry ("Call (4:32)", "Missed call"), closed
threads re-open after a missed customer call, and a `call.ended`
outbound webhook fires when a call ends. Enable it by subscribing your Meta
app's webhook to the **`calls`** field (the Cloud API's
`messages` field alone carries no call events).

> **Migration required:** apply `supabase/migrations/052_whatsapp_calls.sql`
> (adds the `whatsapp_calls` table, widens the `messages.content_type`
> and webhook-log event CHECKs with `'call'`, and gives authenticated
> members read access). No backfill — calls made before the update were
> never recorded and so cannot be reconstructed.

**Answer WhatsApp calls in the browser.** With Calling enabled on the
number, an incoming customer call now rings every agent's open
dashboard (any page) with Answer / Decline. Answering connects the
call over WebRTC from the agent's browser — microphone permission
required — with mute and hang-up controls; the first agent to answer
takes the call and everyone else stops ringing. The call still lands in
the timeline as "Call (m:ss)" when it ends. Calls only ring while an
agent has wacrm open; answered calls are billed per minute by Meta.

> **Migration required:** apply
> `supabase/migrations/053_whatsapp_call_answering.sql` (stores the
> caller's SDP offer, adds `answered_by` / `answered_at`, and adds
> `whatsapp_calls` to the realtime publication).

Outbound calls: agents can click-to-dial a customer via the
**Call on WhatsApp** button in the contact panel — it opens the agent's
own WhatsApp against the contact (via `wa.me`) and writes a timeline
entry. API-dialed outbound calling (call-permission management +
per-minute Meta pricing) is out of scope.

Per-member conversation visibility: an admin can now limit a teammate to
the conversations assigned to them. Ollama joins OpenAI and Anthropic as
an AI provider — including a server you run yourself, so conversations
never leave your machine. And the product can now carry your own name
and logo instead of this one's.

> **Migration required:** apply `supabase/migrations/040_conversation_visibility.sql`
> (adds `profiles.can_view_all_conversations`, defaulting to `true`, and
> rewrites the `conversations` / `messages` / `message_reactions` RLS
> policies to honour it). Existing members are unaffected until the
> switch is turned off for them.
>
> **Migration required:** apply `supabase/migrations/044_ai_reply_suggestions.sql`
> (adds `ai_configs.suggestions_enabled`, default off, and widens the
> `ai_usage_log` mode CHECK). Nothing changes until an admin turns it on.
>
> **Migration required:** apply `supabase/migrations/045_multi_account_membership.sql`
> (adds `account_members`, backfills it from existing profiles, and
> rewrites `is_account_member` — the function every RLS policy in the
> database depends on). Read the notes in that file before applying it
> to production.
>
> **Migration required:** apply `supabase/migrations/046_create_business.sql`
> (adds the `create_account` RPC the sidebar's "New business" entry
> calls). Purely additive — touch no existing row, and nothing changes
> unless somebody starts a business.
>
> **Migration required:** apply `supabase/migrations/047_webhook_event_log.sql`
> (adds the `whatsapp_webhook_logs` table the new Webhook events panel
> streams, puts it in the realtime publication, and adds the
> `is_account_admin_any()` helper its no-account policy uses). Rows
> are written only by the webhook route; nothing changes until Meta
> next posts to your callback.
>
> **Migration required:** apply `supabase/migrations/048_webhook_app_secret.sql`
> (adds `whatsapp_config.meta_app_secret`, nullable). Existing configs
> are untouched; the column is only read when a number is delivered by
> a different Meta App.
>
> **Migration required:** apply `supabase/migrations/041_ollama_provider.sql`
> (widens the `provider` CHECK on `ai_configs` and `ai_usage_log`, adds
> `ai_configs.base_url`, and drops NOT NULL from `ai_configs.api_key`).
> Existing OpenAI and Anthropic configs are untouched.
>
> **Migration required:** apply `supabase/migrations/043_account_branding.sql`
> (adds nullable `brand_name` / `brand_logo_url` to `accounts`). Purely
> additive — an account that sets neither looks exactly as before.

### Added

- **Conversation access per member.** Settings → Members gains an
  "All chats" switch on each agent and viewer row. On (the default) is
  the shared inbox everyone had before; off narrows that member to the
  conversations whose assignee is them, and hides everything else —
  including the message history, the unread badge and the realtime
  stream, because the rule lives in the database policies rather than in
  a query filter. Owners and admins are exempt and show no switch.

  Note that a thread with no assignee is nobody's: a restricted member
  does not see inbound conversations until someone routes one to them.

- **Message attribution.** Outbound messages now record which teammate
  sent them (`messages.sender_id`, which existed since the first
  migration but was never written), and the thread labels the first
  bubble of each run with that person's name. Solo accounts see no
  labels — there is only one possible sender.

  This is not retroactive: messages sent before this release have no
  recorded sender and stay unlabelled, because there is nothing to
  recover them from. Sends through the public API are also unlabelled —
  an API key authenticates the account, not a person.

- **Ollama, self-hosted.** Settings → AI Agents → Setup gains an
  "Ollama (self-hosted)" provider with a server URL field. Point it at
  your own Ollama — `http://localhost:11434`, or `http://ollama:11434`
  under Docker Compose — and drafts, auto-replies and the Playground all
  run locally on your hardware. No API key needed; none is asked for.

- **Ollama Cloud.** The hosted service, as a normal bring-your-own-key
  provider. Its endpoint is fixed in code and not editable per account.

  Both speak the OpenAI chat-completions format, so one adapter now
  serves all three providers.

  > **Security — read before enabling a local Ollama.** A self-hosted
  > server URL is set per account by any admin, and this app fetches it
  > on every reply, which makes it a request-forgery sink. Private and
  > loopback addresses are therefore **rejected by default**; set
  > `AI_ALLOW_PRIVATE_BASE_URL=true` to allow them. Do that on a
  > single-tenant install you run for your own team. On a deployment
  > hosting accounts you do not control, leave it off — turning it on
  > lets those admins point the agent at services on your internal
  > network. Hosted providers ignore the stored URL entirely, so the
  > flag has no bearing on them.

  Semantic search in the knowledge base still needs an OpenAI embeddings
  key: the stored vectors are 1536-dimensional (migration 030) and
  re-embedding at another dimension is a schema change, not a setting.
  An Ollama account can run chat entirely locally and leave that field
  blank for keyword search.

- **Branding.** Settings → Appearance gains a Branding section: set
  your own product name and logo, and they replace the built-in ones in
  the sidebar and the browser tab for everyone in the account. Admins
  and owners only; everyone else sees the section read-only.

  Leaving the name blank is not the same as typing the default into it.
  Blank means "unbranded", and an unbranded install reads its name from
  the translation files — so it still says the right thing in each
  person's language. A name you set is used verbatim in every language,
  which is what you want for a business name and not what you want for
  a product description.

  The logo is a URL rather than an upload, and is rendered in a plain
  `<img>` the viewer's browser loads. Nothing on the server fetches it,
  and the API restricts it to http/https so an admin cannot put a
  script-bearing URL in front of their colleagues.

- **A sound for new messages.** The dashboard now chimes when a
  customer messages you, from anywhere in the app — not just the inbox.
  Turn it on or off under Settings → Appearance, where there is also a
  Play sample button so you can hear it before relying on it. It is a
  per-device preference, not an account one.

  It only fires for messages a customer sent: your own outbound
  messages, AI auto-replies and flow sends stay silent. A burst of
  messages chimes once rather than once each, and an agent restricted
  to their own conversations is not chimed at by anyone else's.

  Two things browsers impose that are worth knowing: audio is blocked
  until you have clicked or typed somewhere on the page, so the first
  chime of a session waits for that; and the sound is generated rather
  than downloaded, so it works with the tab offline.

- **One login, several businesses.** A person can now belong to more
  than one account and switch between them from the sidebar. Each
  business keeps its own WhatsApp number, contacts, pipelines, templates
  and settings; agents shared across two businesses see one at a time,
  never both at once.

  Accepting an invitation used to move you: it reassigned your profile
  to the inviter's account and deleted your own, which is why it refused
  anyone whose account already held data. It now adds a membership and
  switches you in, leaving your own business untouched — so that refusal
  is gone with the data loss that caused it.

  Being removed from a business no longer exiles you to a fresh account
  unless it was your only one. Roles are per business: an admin of one
  cannot change what you are in another.

  Switching reloads the page. Everything in memory — cached lists, open
  realtime channels — belongs to the business you are leaving, and the
  database stops returning it the moment you switch, so a reload is the
  honest way to get a clean slate.

  Starting a business no longer requires an invitation: "New business"
  at the bottom of the sidebar names a business, creates it with you as
  its owner, and switches you into it. Existing businesses are untouched.

- **Webhook events, live.** Settings → Webhook events streams what Meta
  sends the webhook callback URL — inbound messages, delivery-status
  updates, handshake attempts — plus everything the app dropped or
  failed to process, with the raw payload a click away. Until now
  those events were console lines a self-hoster could never read
  (the empty-inbox failure in issue #301 was debugged print-statement
  by print-statement). Admin-only; events older than 7 days are
  pruned automatically.

- **Numbers served by other Meta apps.** A business whose WhatsApp
  number is delivered by a Meta App other than this deployment's can
  now set that app's secret (Settings → WhatsApp → Meta App Secret).
  The webhook verifies each POST against the deployment secret and
  every account-supplied one, so such a business's inbound traffic is
  accepted instead of bounced as an invalid signature. Secrets are
  encrypted at rest and never sent back to the browser.

- **Templates over the public API.** `templates:manage` joins the API
  key scopes: list / create (submit to Meta for approval) / read, edit-
  and-resubmit, and delete move to `/api/v1/templates` — the same
  lifecycle the dashboard drives, so scripts and external systems can
  maintain the catalog without the UI. Body shape matches the
  dashboard's template form; Meta's review still applies and statuses
  (PENDING / APPROVED / REJECTED / PAUSED) are returned verbatim.

- **Machine-readable API contract.** `GET /api/v1/openapi.json` serves
  the whole API as an OpenAPI 3.1 document — scopes, pagination, the
  response envelope, and per-endpoint schemas included — generated
  from the same constants the routes use, with a test that fails if a
  route ships undocumented. Give an integrator a key and that URL
  and they need nothing else.
- **Suggested replies in the inbox.** When a customer message is
  waiting, the composer offers a few replies to pick from. Click one and
  it lands in the box for you to edit before sending — nothing goes out
  on its own. Admins turn it on under Settings → AI Agents → Behaviour;
  it is off by default.

  The difference from the ✨ draft button is who started it. A draft
  costs a provider call because an agent asked for one. Suggestions cost
  one because a customer wrote in, so they are opt-in for the same
  reason the auto-reply bot is, and they are logged under their own
  usage mode rather than folded into drafting — otherwise automatic
  spend hides inside the figure for spend somebody chose.

  They are asked for once per waiting message, not once per visit, so
  switching between conversations re-reads what was already generated.
  They stay quiet when you have started typing, when you sent the last
  message, and once the 24-hour window closes.

- **WhatsApp Forms (Meta Flows).** Settings → WhatsApp Forms creates the
  account's forms with or without AI, maps submitted fields onto the
  contact, and any published form can be attached to a message by the
  composer, the chatbot builder and the public API. When Meta refuses
  to publish a form — its account-level integrity check, usually
  business verification or display name still in review — the form is
  kept as a draft with the refusal explained, instead of vanishing with
  only Meta's raw error to show.

  > **Migration required:** apply `supabase/migrations/050_whatsapp_flows.sql`
  > (the `whatsapp_flows`, `whatsapp_flow_tokens` and
  > `whatsapp_flow_responses` tables the feature reads and writes), then —
  > only if the AI form builder is used — `051_ai_form_builder_usage.sql`
  > (adds the usage rows it logs).

- **Video and document template headers.** Template headers beyond
  images used to require a manually-pasted Resumable Upload handle.
  The auto-upload that image headers already had (fetch
  `header_media_url`, SSRF-guarded; upload; store the handle) now
  covers video (MP4/3GP, ≤ 25 MB) and document (PDF, Office, TXT,
  ≤ 100 MB) headers too.

- **Webhooks settings section.** Outgoing webhook endpoints (migration
  028's `webhook_endpoints`) were manage-only through the public API —
  you needed an API key just to register a sink. Settings gains a
  Webhooks section (admin-gated writes; roster visible to any member)
  driving new session-auth routes (`GET/POST /api/webhook-endpoints`,
  `PATCH/DELETE /api/webhook-endpoints/{id}`) over the same
  validation, serialization and one-time secret reveal the
  `webhooks:manage` API scope uses. The signing secret is shown once
  at creation, like API keys; endpoint URLs must be https://.

### Fixed

- **Image-header templates no longer hard-require `META_APP_ID`.**
  The Resumable-Upload session that uploads a template's header sample
  is keyed on the app that owns the account's access token, and one
  deployment-wide variable can't match every token in a multi-business
  setup (tokens from different Meta apps — the same split webhook
  signature verification already handles). wacrm now reads the app id
  from the token itself (`GET /app`); `META_APP_ID` is only the
  fallback for when Graph can't answer.

- **Reply quotes credited the wrong person.** Quoting any outbound
  message showed a bare "(me)" regardless of who had actually sent it,
  because the quote reused a translation string meant as a suffix after
  a name. Quotes now name the real sender, with "(me)" appended only
  when it was you.

## [0.8.1] — 2026-07-10

Fixes inbound chats fragmenting into multiple threads for the same
number.

> **Migration required:** apply `supabase/migrations/036_conversation_contact_dedup.sql`
> (merges any existing duplicate conversations into the oldest thread —
> no messages are lost — then adds a `UNIQUE (account_id, contact_id)`
> index so one contact can only ever have one conversation).

### Fixed

- **Duplicate chats for a single contact.** An inbound message could
  create a second conversation for a contact under a race (Meta retries a
  delivery, or a batch fans out to concurrent runs). Once two existed,
  the `.single()` lookup errored on every later message and the webhook
  created yet another conversation each time, snowballing into a wall of
  duplicate chats. The find-or-create now resolves to the oldest existing
  thread and a DB unique index makes the one-conversation-per-contact
  rule authoritative. The same hardening was applied to the public-API
  conversation resolver. (Issue #363)

## [0.8.0] — 2026-07-08

Polishes the AI auto-reply bot: it's now **visible and controllable from
the inbox**, its **handoff actually hands off**, and its **token spend is
logged**.

> **Migration required:** apply `supabase/migrations/033_ai_reply_polish.sql`
> (adds `messages.ai_generated`, `ai_configs.handoff_agent_id`,
> `conversations.ai_handoff_summary`, and the `ai_usage_log` table).

### Added

- **"AI" badge in the inbox.** Replies the bot sent are tagged with a
  small ✨ AI badge, so agents can tell an automated reply from their own
  or a Flow's at a glance. (New `messages.ai_generated` flag; only the
  auto-reply bot sets it.)
- **Take over / Resume from the thread.** A banner on AI-handled
  conversations lets an agent **Take over** (pauses the bot for that
  thread and assigns it to them) or **Resume AI** (hands the thread back
  and clears the pause). Backed by `POST /api/ai/autoreply/[id]`.
- **Real handoff.** When the bot bails (can't help, or hits the reply
  cap) it now (1) routes the conversation to a configurable **handoff
  target** — a specific agent, or the unassigned queue — and (2) leaves a
  short **internal note** summarizing the exchange for whoever picks it
  up. Assigning fires the existing assignment notification. Pick the
  target under **AI Agents → Setup → Hand off to**.
- **Token-usage logging + dashboard.** Every draft and auto-reply records
  its provider token counts to the new `ai_usage_log` table
  (admin-readable). A new **AI Agents → Usage** tab (admin-only) charts
  daily token spend on your BYO key with per-mode and per-model
  breakdowns, backed by `GET /api/ai/usage`. Counts only — no message
  content is stored or shown.

### Changed

- Auto-reply now has an **account-wide rate limit** (30/min) on top of
  the existing per-conversation cap, so a burst of inbound can't run your
  provider key past its limit. Over the limit, inbounds simply wait in
  the inbox for a human instead of being auto-answered.

## [0.7.0] — 2026-07-02

Promotes the AI assistant to a first-class **AI Agents** section in the
sidebar — it's no longer tucked inside Settings.

### Added

- **AI Agents (sidebar).** A dedicated `/agents` area with two tabs:
  - **Playground** — a test chat to message your agent and see its
    grounded, multi-turn replies (and where it would hand off to a human)
    *before* it ever answers a real customer. Runs the exact same path as
    the auto-reply bot (knowledge-base retrieval + your provider), and
    works even before you flip the master switch on, so you can try, then
    enable. Backed by `POST /api/ai/playground`.
  - **Setup** — the provider/key, business context, knowledge base, and
    auto-reply controls (moved here from Settings → AI Assistant).

### Changed

- The AI configuration moved out of **Settings → AI Assistant** into the
  new **AI Agents** section. No data change — same account config, new
  home. No migration required.

## [0.6.0] — 2026-07-02

Adds an **AI knowledge base** so the assistant (0.5.0) can answer from
your own content instead of handing off. Paste FAQs, policies, or
product details under **Settings → AI Assistant → Knowledge base**; the
relevant excerpts are retrieved into every draft and auto-reply.

### Added

- **Knowledge base with hybrid retrieval.** Lexical Postgres full-text
  search works for every account with no extra credentials. Optional
  **semantic search** (pgvector, OpenAI `text-embedding-3-small`) turns
  on when you add an **embeddings key** — semantic-primary, topped up
  with lexical to fill the result set. Anthropic-only accounts (Anthropic
  has no embeddings API) keep the lexical path with zero extra setup.
- **Knowledge base manager** in Settings — add/edit/delete documents and
  a **Reindex** action to backfill embeddings after adding a key. Both
  drafts and the auto-reply bot are grounded in the retrieved excerpts,
  and the prompt still instructs the model to hand off (auto-reply) or
  say it will follow up (draft) when the KB doesn't cover the question.
  **Migration required:** apply `supabase/migrations/030_ai_knowledge.sql`
  (enables `pgvector`; adds `ai_knowledge_documents` + `ai_knowledge_chunks`
  and an `embeddings_api_key` column on `ai_configs`).

## [0.5.0] — 2026-07-02

Adds the **AI reply assistant** — bring-your-own-key. Each account
pastes its own OpenAI or Anthropic key under **Settings → AI
Assistant**; wacrm calls the provider directly with that key, so
there's no per-seat AI fee and your conversation data never leaves
your own infrastructure for a wacrm-run service. The key is stored
AES-256-GCM-encrypted at rest (same as WhatsApp tokens) and never
returned to the client after saving.

### Added

- **AI-drafted replies in the inbox.** A ✨ button in the composer
  (agent+) reads the recent conversation and drops a suggested reply
  into the box for the agent to edit and send. Read-only server-side —
  `POST /api/ai/draft` never sends or stores anything. Respects your
  business context / persona from the settings prompt.
- **AI auto-reply bot.** When enabled, inbound messages that no
  deterministic Flow consumed and that have no agent assigned get an
  automatic LLM reply. Bounded by a per-conversation cap
  (`auto_reply_max_per_conversation`, default 3) and a clean human
  handoff: when the model can't confidently help — or the customer
  asks for a person — it stays silent and leaves the message for a
  human, and won't auto-reply on that thread again until re-enabled.
  Flows always win over the bot.
- **Settings → AI Assistant** (admin+ to edit): pick provider + model,
  paste your key, add business context/tone, toggle the assistant and
  auto-reply, set the per-conversation cap, and **Test key** against
  the provider before saving.
- Providers: OpenAI (Chat Completions) and Anthropic (Messages) behind
  one interface; model is a free-text field with sensible defaults, so
  you can point it at any current model your key can access.
  **Migration required:** apply
  `supabase/migrations/029_ai_reply.sql` (adds `ai_configs` +
  per-conversation auto-reply columns on `conversations`).

## [0.4.0] — 2026-07-01

Completes the public API (#245): **outbound event webhooks** so
automations can *react* to activity instead of polling.

### Added

- **Outbound event webhooks (`/api/v1/webhooks`).** Register an HTTPS
  endpoint (scope `webhooks:manage`) to be POSTed to when an event
  happens in your account — `message.received`, `message.status_updated`,
  or `conversation.created`. Manage endpoints with
  `GET/POST /api/v1/webhooks` and `GET/PATCH/DELETE /api/v1/webhooks/{id}`.
  Each delivery is signed with an `X-Wacrm-Signature`
  (HMAC-SHA256 over `timestamp.body`) so receivers can verify
  authenticity and reject replays; the signing secret is returned once
  at creation and stored encrypted. Delivery is best-effort — an
  endpoint that fails repeatedly is auto-disabled after a threshold of
  consecutive failures. See `docs/public-api.md`.
  **Migration required:** apply
  `supabase/migrations/028_webhook_endpoints.sql`.
  ([#245](https://github.com/ArnasDon/wacrm/issues/245))

## [0.3.0] — 2026-07-01

Multi-user accounts ship. Every wacrm install is multi-tenant on the
database side: a single user's signup creates a fresh "account", and
every row is scoped to that account rather than to the user directly.
This release also opens the user-visible **Members** surface — invite
teammates by link, manage their roles, transfer ownership — to all
users. The `'account_sharing'` beta gate that hid it during
development is removed (mirrors the Flows soft-GA in 0.2.0). Existing
self-hosted instances keep working: every existing user is backfilled
as the sole owner of their own account and sees identical data, and a
solo owner who never invites anyone sees the same single-user app they
always did.

### Added

- **Public REST API (`/api/v1`) — groundwork.** A scoped, revocable
  **API key** system so you can drive wacrm from your own scripts and
  automations. Create keys under **Settings → API keys** (admin+),
  grant only the scopes each integration needs, and authenticate with
  `Authorization: Bearer <key>`. Keys are account-scoped and stored
  hashed (plaintext shown once). This release ships the auth layer,
  scopes, per-key rate limiting, the management UI, and a
  `GET /api/v1/me` probe to verify a key. See
  `docs/public-api.md`. **Migration required:** apply
  `supabase/migrations/026_api_keys.sql`. ([#245](https://github.com/ArnasDon/wacrm/issues/245))
- **Public REST API — data endpoints.** Built on the key auth above,
  so external automations can read and drive the CRM:
  - `POST /api/v1/messages` — send a text / template / media message to
    a phone number; finds-or-creates the contact + conversation
    (`messages:send`).
  - `GET/POST /api/v1/contacts`, `GET/PATCH /api/v1/contacts/{id}` —
    list (search + tag filter), create (find-or-create by phone), read,
    and update contacts, including tags (`contacts:read` /
    `contacts:write`).
  - `GET /api/v1/conversations`, `GET /api/v1/conversations/{id}`, and
    `GET /api/v1/conversations/{id}/messages` — browse conversations and
    their message history with delivery status (`conversations:read` /
    `messages:read`).
  - `POST /api/v1/broadcasts` + `GET /api/v1/broadcasts/{id}` — launch a
    template broadcast to a recipient list and poll its progress
    (`broadcasts:send`).
  All list endpoints share one cursor-pagination contract
  (`{ data, meta: { next_cursor } }`). No migration required — the
  scopes already existed and the tables are unchanged. Outbound event
  webhooks (react to inbound messages) are the remaining roadmap item.
  See `docs/public-api.md`. ([#245](https://github.com/ArnasDon/wacrm/issues/245))

### Changed

- **Tenancy moves from per-user to per-account.** RLS on every
  domain table (contacts, conversations, messages, broadcasts,
  automations, flows, pipelines, templates, tags, …) now checks
  account membership via a new SECURITY DEFINER helper
  `is_account_member(account_id, min_role)` instead of
  `auth.uid() = user_id`. The `user_id` columns stay on every row
  for assignment / audit but no longer enforce isolation.
- **WhatsApp config is one-per-account, not one-per-user.** The
  `whatsapp_config.UNIQUE(user_id)` constraint is replaced by
  `UNIQUE(account_id)`.
- **`flow_runs` idempotency key swaps to `(account_id, contact_id)`**
  so two accounts sharing a contact phone number can each run their
  own flows independently.
- **The signup trigger (`handle_new_user`) now also creates a
  personal account** and links the new profile to it as `owner`.

### Changed

- **Flow-media storage is now account-scoped.** Migration 016
  pathed uploaded files under `auth.uid()/...`, which orphaned
  flow media when a teammate left a shared account. New uploads
  go under `account-<account_id>/...` and any account member
  with the right role can edit them. Legacy paths remain
  writable by the original uploader for backward compatibility.
- **Webhook contact lookup now pre-filters in SQL.** Previously
  pulled every contact in an account just to JS-filter to one
  row by phone — fine when account = one user, painful when
  account = team. Pre-filter by phone suffix on the database
  side; re-apply `phonesMatch` on the (typically 0-2 row)
  candidate set.

### Migration required

- `supabase/migrations/020_account_sharing_followups.sql` —
  composite partial indexes on `automations(account_id,
  trigger_type) WHERE is_active` and `flows(account_id) WHERE
  status='active'` for the engine dispatch hot path; updated
  `flow-media` storage RLS to allow account-member writes under
  the new path convention. Idempotent.

- **Role-aware UI gating across the app.** The inbox composer's
  send button + textarea, the "New broadcast / automation / flow"
  buttons, the "Add pipeline / deal" buttons, and the "Add /
  Import contact" buttons are now disabled-with-tooltip for
  viewers (and for agents on settings-class actions). Choice:
  show-but-disable rather than hide, so the UI never feels
  silently broken to a teammate looking at a feature they don't
  yet have permission for.
- **Sidebar surfaces the active account** above the user info
  whenever the account name differs from your own — i.e. once
  you've renamed the account or joined a shared one. A default
  solo account is named after you, so the strip stays hidden to
  avoid duplicating your name in the footer.
- **Members is open to all users.** The `account_sharing` beta
  flag that hid the Settings → Members tab and the sidebar
  account strip during development is gone; the multi-user
  surface is now part of the standard app. (Same soft-GA move as
  Flows in 0.2.0.)

### Fixed

- **Inbound WhatsApp messages now land in the shared inbox.** The
  webhook + automations + flows engines used to route inbound
  events by `user_id`, which after the 017 migration only matched
  the WhatsApp config owner's automations / flows — teammates'
  rules never fired. PR 8 of the multi-user series flips every
  lookup to `account_id` so any member of the account sees the
  inbound message and any teammate's automation or flow can react
  to it. Also fixes incipient NOT NULL violations on
  `automation_logs`, `automation_pending_executions`, `flow_runs`,
  and `deals` — those tables gained `account_id NOT NULL` in 017
  but the engines hadn't yet been updated to populate it.

### Added

- **Duplicate phone numbers are now prevented across contacts.** A
  phone number can no longer become more than one contact in the same
  account. Adding a contact whose number already exists is blocked
  with a link to the existing record (and a softer warning for
  near-matches that share their last 8 digits); CSV import de-dupes
  within the file and against existing contacts, reporting
  "X imported, Y duplicates skipped". The rule is enforced by a
  database unique index on the normalized number, so the WhatsApp
  webhook, the form, import, and any future path all agree. Existing
  duplicates are merged into the oldest contact on upgrade (their
  conversations, deals, notes, and tags are re-pointed, nothing is
  lost). Closes #212.
- **Configurable default deal currency.** Each account can now pick
  its default currency under **Settings → Deals** (admin+); the app
  previously hardcoded USD throughout. New deals default to it, and
  pipeline-stage totals, the dashboard "Open Deals Value" card, the
  pipeline-value donut, and automation-created deals all use it.
  Existing deals keep the currency they were saved with — totals are
  shown in the account default with no exchange-rate conversion (one
  currency per account). Full guide:
  [Default currency](https://wacrm.tech/docs/settings#deals).
- **Members tab in Settings.** The user-facing surface for the
  multi-user APIs below, available to everyone (no beta flag). From
  Settings → **Members** an admin or owner can: see who's on the
  account with their role and join date, invite teammates by
  generating a one-time share link (pick the role + optional
  expiry), revoke pending invites, change a member's role, remove a
  member, and — as owner — transfer ownership. Recipients accept via
  a public `/join/[token]` page. Full guide:
  [Members docs](https://wacrm.tech/docs/members).
- **Account & member management API** — server-side endpoints
  backing the Members tab. All routes are role-gated and
  return Supabase-RLS-scoped data.
  - `GET /api/account` — caller's account + role. Any member.
  - `PATCH /api/account` — rename the account. Admin+.
  - `GET /api/account/members` — list members. Email visible to
    admin+ only; agents/viewers see name + avatar + role +
    joined date.
  - `PATCH /api/account/members/[userId]` — change a member's
    role. Admin+. Owner promotion/demotion goes through the
    transfer endpoint instead.
  - `DELETE /api/account/members/[userId]` — remove a member.
    Admin+. The removed user keeps their login and is moved to a
    freshly-created personal account (mirror of the signup flow).
  - `POST /api/account/transfer-ownership` — owner only. Atomic
    swap with the named member.
- **Invitation API + redeem flow** — the no-email, link-only
  invite path that powers the Members tab's "Invite member" button
  and the `/join/[token]` accept page.
  - `GET /api/account/invitations` — list outstanding (admin+).
  - `POST /api/account/invitations` — create an invite, returns
    the plaintext token + share URL **exactly once** (we store
    only the SHA-256 hash on the row). Body
    `{ role, expiresInDays?, label? }`. Admin+.
  - `DELETE /api/account/invitations/[id]` — revoke (admin+).
  - `GET /api/invitations/[token]/peek` — public, per-IP
    rate-limited. Returns `{ ok, account_name, role, expires_at }`
    or `{ ok: false, reason }` so the join page can render
    "You're being invited to <Account> as <Role>".
  - `POST /api/invitations/[token]/redeem` — authenticated.
    Atomically moves the caller's profile to the inviter's
    account and cleans up the orphan personal account. Refuses
    with 409 if the caller's current account already contains
    domain data (no silent data loss).

### Migration required

Apply against your Supabase project before deploying this version:

- `supabase/migrations/017_account_sharing.sql` — introduces the
  `accounts` and `account_invitations` tables plus an
  `account_role_enum` type; adds `account_id` to every
  user-scoped table and backfills it; rewrites every RLS policy;
  replaces the new-user trigger. Idempotent. **No data loss** —
  every existing user is mapped to a freshly-created account
  with role `owner` and every existing row of theirs is linked
  to that account.
- `supabase/migrations/018_account_member_rpcs.sql` — adds three
  `SECURITY DEFINER` RPCs (`set_member_role`,
  `remove_account_member`, `transfer_account_ownership`) that
  back the member-management API. They self-check the caller's
  role and raise SQLSTATE `42501` / `22023` on forbidden / bad
  input so the API layer can map cleanly to 403 / 400.
  Idempotent.
- `supabase/migrations/019_invitation_rpcs.sql` — adds two
  `SECURITY DEFINER` RPCs: `peek_invitation` (anonymous read by
  token hash, returns a fixed-shape JSON envelope) and
  `redeem_invitation` (authenticated atomic move + orphan
  cleanup, with a domain-data safety check). Both bypass the
  RLS that would otherwise block their reads/writes. Idempotent.
- `supabase/migrations/021_account_default_currency.sql` — adds
  `accounts.default_currency` (`TEXT NOT NULL DEFAULT 'USD'`, with a
  3-letter-code `CHECK`) backing the configurable default currency.
  Idempotent; existing accounts backfill to `USD`. **Apply before
  deploying** — the app now reads this column when loading the
  account, so an un-migrated database breaks account loading.
- `supabase/migrations/022_contact_phone_dedup.sql` — adds the
  generated `contacts.phone_normalized` column, **merges existing
  duplicate contacts into the oldest** (re-pointing conversations,
  deals, notes, tags, custom values, and broadcast recipients — no
  data loss), then adds a `UNIQUE (account_id, phone_normalized)`
  index. Idempotent. **Apply before deploying** — CSV import reads
  `phone_normalized`, and the index is what enforces de-duplication
  for every write path. The one-shot merge runs inside the migration.

## [0.2.2] — 2026-05-29

Flow nodes can now send media. Closes the most-requested gap from user
feedback after the v0.2.0 Flows launch — flows were text-only and
couldn't deliver an invoice, receipt, product photo, or short demo
video mid-conversation.

### Added

- **`send_media` flow node.** Send an image (PNG / JPEG / WebP), video
  (MP4 / 3GP), or document (PDF, Word, Excel, PowerPoint, TXT) to the
  customer from any point in a flow. Pick a file in the builder, it
  uploads to the new `flow-media` Supabase Storage bucket, and Meta
  fetches the public URL at send time. Optional caption (1024 char cap,
  supports `{{vars.X}}` interpolation); documents also take an optional
  filename shown in the recipient's chat. Auto-advances after send —
  same suspend semantics as `send_message`.
  ([#156](https://github.com/ArnasDon/wacrm/pull/156))

### Migration required

Apply against your Supabase project before deploying this version:

- `supabase/migrations/016_flow_media.sql` — does two things:
  1. Adds `'send_media'` to the `flow_nodes.node_type` CHECK
     constraint. Without this the `send_media` node fails to save with
     a constraint violation.
  2. Creates the public `flow-media` Supabase Storage bucket (16 MB
     file-size cap, image / video / document MIME allowlist) plus
     per-user RLS policies (path prefix = `auth.uid()`). Without this
     the builder's file picker fails on upload. Same shape as the
     `avatars` bucket from migration 008 — the bucket is **public** so
     Meta can fetch the URL without credentials.

The migration is idempotent and safe to re-run.

## [0.2.1] — 2026-05-26

Bug-fix release. Plugs a silent inbound-message drop that triggered
when two users on the same instance saved the same WhatsApp
`phone_number_id`.

### Fixed

- **Inbound WhatsApp messages no longer silently disappear** when two
  users have claimed the same `phone_number_id`. Previously the
  webhook used `.single()` to look up the owning config, which errors
  `PGRST116` for both 0 rows *and* ≥2 rows — the second user's save
  put the DB into the ≥2-row state and every inbound message was
  dropped while the log misleadingly reported *"No config found for
  phone_number_id"*. Three layers of fix: `POST /api/whatsapp/config`
  now returns **409** when another user has already claimed the
  number, the webhook lookup distinguishes 0 rows from ≥2 rows and
  logs the conflicting `user_id`s, and a new DB constraint
  (`UNIQUE(phone_number_id)`) prevents the bad state at the storage
  layer. Reported in
  [#136](https://github.com/ArnasDon/wacrm/issues/136), fixed in
  [#143](https://github.com/ArnasDon/wacrm/pull/143).

### Migration required

Apply against your Supabase project before deploying this version:

- `supabase/migrations/013_whatsapp_config_phone_number_id_unique.sql`
  — adds `UNIQUE(phone_number_id)` to `whatsapp_config`. **Fails
  loudly with a copy-pasteable resolution hint** if duplicate rows
  already exist; auto-deduping would destroy encrypted tokens, so
  the operator picks which row keeps the number. To check first:

  ```sql
  SELECT phone_number_id, array_agg(user_id) AS owners, count(*) AS n
  FROM whatsapp_config
  GROUP BY phone_number_id
  HAVING count(*) > 1;
  ```

  If that returns rows, `DELETE` the duplicate row(s) you want to
  drop, then re-run the migration.

### Note on multi-user setups

wacrm is intentionally **single-tenant per WhatsApp number**. RLS on
`conversations`/`messages` is `auth.uid() = user_id`, so a second
user physically cannot read messages routed to a different owner —
two users sharing one number was never supported. If you need
multiple humans handling the same inbox, run them under one shared
account.

## [0.2.0] — 2026-05-22

The **Flows** release. Adds a no-code, branching, button-driven WhatsApp
conversation engine that runs alongside Automations. Also ships a
5-theme color picker in Settings and opens Flows to all users.

### Added

#### Flows — branching chatbot conversations

- **Module + schema.** New `flows`, `flow_nodes`, `flow_runs`,
  `flow_run_events` tables with partial unique indexes that enforce
  one active run per contact. Widened `messages.content_type` CHECK
  to accept `'interactive'`; added `interactive_reply_id` column so
  the inbox can render button/list taps.
  ([#112](https://github.com/ArnasDon/wacrm/pull/112))
- **Runner engine.** `dispatchInboundToFlows` parses every inbound
  webhook, decides whether the message is a reply on an active run
  or a fresh trigger, advances the state machine, and reports back
  to the webhook so consumed messages don't also fire automations.
  Idempotent on Meta's `message_id`.
  ([#114](https://github.com/ArnasDon/wacrm/pull/114))
- **No-code builder UI** at `/flows`. Linear-list editor with
  per-node config forms, live validator, draft/active/archived
  status, and a 5-route REST API (`GET/POST /api/flows`,
  `GET/PUT/DELETE /api/flows/[id]`, `POST /api/flows/[id]/activate`,
  `GET /api/flows/[id]/runs`, `GET /api/flows/templates`).
  ([#115](https://github.com/ArnasDon/wacrm/pull/115))
- **Templates + v1.5 node types.** Three starter templates
  (Welcome menu, FAQ bot, Lead capture) cloneable from the New-flow
  dialog. Three new node types: `collect_input` (capture customer
  text into a variable), `condition` (branch on var / tag / contact
  field), `set_tag` (add or remove a tag). `{{vars.X}}` interpolation
  in send_message + collect_input prompts. Per-flow run-history
  viewer at `/flows/[id]/runs`.
  ([#117](https://github.com/ArnasDon/wacrm/pull/117))
- **Stale-run sweep cron** at `GET /api/flows/cron` — marks runs
  past their configured timeout (default 24h) as `timed_out` so
  abandoned conversations free up the contact for new triggers.
  Reuses `AUTOMATION_CRON_SECRET`.
  ([#114](https://github.com/ArnasDon/wacrm/pull/114))

#### Color themes

- **5 color themes** (Violet default, Emerald, Cobalt, Amber, Rose)
  selectable from a new **Appearance** tab in Settings. CSS variables
  scoped under `html[data-theme="..."]`, applied at runtime via
  `dataset.theme`, persisted to `localStorage`. Inline boot script in
  `layout.tsx` replays the choice before first paint so there's no
  flash of the default.
  ([#132](https://github.com/ArnasDon/wacrm/pull/132))
- **Theme tokenization sweep** — every previously hard-coded
  `violet-*` Tailwind class replaced with `primary` tokens across
  ~49 files. Picking a non-violet theme now themes the whole app,
  not just the chrome.
  ([#133](https://github.com/ArnasDon/wacrm/pull/133))

### Changed

#### Flows — soft-GA

- **Flows is now available to every authenticated user.** The
  per-account beta gate is gone; the sidebar entry + page header
  carry a small "Beta" chip as the only remaining signal.
  ([#134](https://github.com/ArnasDon/wacrm/pull/134))
- **Editor UX**:
  - Internal `node_key` + per-button/row `reply_id` identifiers
    hidden behind a per-node "Show advanced" disclosure.
    ([#118](https://github.com/ArnasDon/wacrm/pull/118))
  - `send_list` nodes can have multiple sections.
    ([#119](https://github.com/ArnasDon/wacrm/pull/119))
  - Collapsed node cards show a 1-line content preview per node
    type (text excerpt, button titles, condition summary, etc.).
    ([#120](https://github.com/ArnasDon/wacrm/pull/120))
  - Validation issues are clickable: jump to + flash the offending
    node.
    ([#121](https://github.com/ArnasDon/wacrm/pull/121))
  - Unsaved-changes "● Edited" indicator + `beforeunload` reload
    guard.
    ([#122](https://github.com/ArnasDon/wacrm/pull/122))
  - New-flow dialog actually widens to fit the 3 template cards
    (was capped at 384px by a baked-in `sm:max-w-sm` from shadcn).
    ([#129](https://github.com/ArnasDon/wacrm/pull/129),
    [#131](https://github.com/ArnasDon/wacrm/pull/131))
  - Validation panel pinned to the viewport bottom so
    activate-readiness follows the user as they scroll through nodes.
    ([#130](https://github.com/ArnasDon/wacrm/pull/130))

#### Engine reliability

- **Atomic `execution_count` increment** via SECURITY DEFINER RPC —
  prevents lost counts when two webhooks start runs concurrently.
  Mirrors the automations engine pattern.
  ([#124](https://github.com/ArnasDon/wacrm/pull/124))
- **Preload all flow_nodes once per dispatch** — one SELECT per
  inbound instead of one per advance-loop iteration. A 5-node
  auto-advance chain now costs 1 round trip, not 5.
  ([#125](https://github.com/ArnasDon/wacrm/pull/125))
- **Wasted re-read dropped** after reprompt reset; `loadActiveRun`
  switched to defensive `.limit(1)` so a migration glitch producing
  duplicates can't crash dispatch.
  ([#126](https://github.com/ArnasDon/wacrm/pull/126))

### Security

- **PII redacted from `reply_received` event payload** — customer
  text is no longer persisted to `flow_run_events.payload`; only
  the length is. A `collect_input` prompt asking "what's your card
  number?" used to leave the PAN sitting in the events table.
  ([#123](https://github.com/ArnasDon/wacrm/pull/123))
- **Constant-time cron-secret compare** on `/api/flows/cron`
  (`crypto.timingSafeEqual`) to close a theoretical
  timing-side-channel on the `x-cron-secret` header check.
  ([#127](https://github.com/ArnasDon/wacrm/pull/127))

### Fixed

- **`/flows` no longer spuriously redirects to `/dashboard`** when
  navigating in. Root cause: `useAuth` flipped `loading: false`
  before the profile fetch resolved. `use-auth` now exposes a
  separate `profileLoading` boolean.
  ([#128](https://github.com/ArnasDon/wacrm/pull/128))

### Migration required

Apply, in order, against your Supabase project:

1. `supabase/migrations/010_flows.sql` — Flows core tables, indexes,
   RLS policies, and the `messages` schema widening.
2. `supabase/migrations/011_profile_beta_features.sql` — adds the
   `profiles.beta_features` column. Surviving for future betas;
   Flows no longer reads it.
3. `supabase/migrations/012_flows_increment_counter.sql` — atomic
   counter RPC. Without this the engine still runs but
   `flows.execution_count` is racy.

Each migration is idempotent — safe to re-run if you're not sure
whether you applied a previous one.

### Removed

- **`src/lib/flows/feature-flag.ts`** + its tests. Flows is open to
  all users; the `profiles.beta_features` column itself survives
  for future beta gates.
  ([#134](https://github.com/ArnasDon/wacrm/pull/134))

---

## [0.1.1] — 2026-05-19

### Added

- Chat actions in the inbox: emoji reactions, reply-with-quote, and
  copy-text on individual messages. Hover on desktop, long-press on
  touch. Outbound reactions and replies forward to WhatsApp via the
  Cloud API; inbound reactions and swipe-replies from customers
  arrive through the webhook and appear in real time.

### Migration required

- Apply `supabase/migrations/009_message_actions.sql` to your
  Supabase project. It adds `messages.reply_to_message_id` and the
  new `message_reactions` table (with RLS and realtime). The
  migration is idempotent — safe to re-run.

### Changed

- The webhook no longer stores inbound customer reactions as fake
  text messages. They are written to `message_reactions` instead,
  so any custom queries that counted reactions as messages will
  need updating.

---

## [0.1.0]

Initial template release. Core CRM: inbox, contacts, pipelines,
broadcasts, automations (with a Wait-step cron drain), WhatsApp
Cloud API integration, Supabase auth + RLS.
