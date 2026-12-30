-- ============================================================
-- 052_whatsapp_calls.sql — track WhatsApp voice/video calls
--
-- Meta delivers call activity on the 'calls' webhook field (the user
-- must subscribe their app to it in the Meta App dashboard): Call
-- Connect events when a call starts, status events (RINGING / ACCEPTED
-- / REJECTED) for business-initiated calls, and a Call Terminate event
-- with the final status, start/end timestamps and duration when the
-- call ends. This table is the canonical record of those events.
--
-- wacrm records calls; it does not host call media. Answering or
-- placing a call requires a WebRTC media stack with an SDP connection
-- (see developers.facebook.com/docs/whatsapp/cloud-api/calling), which
-- is beyond a CRM's job — so the route writes call rows here and
-- projects each TERMINATED call into `messages` (content_type 'call',
-- message_id = the WhatsApp call id) so the existing inbox timeline,
-- /api/v1 conversation feed and realtime surfaces show it with zero
-- changes of their own. Full call metadata lives here; the message row
-- carries only the human summary.
--
-- call_id is globally unique at Meta ("wacid.…") — the webhook may
-- redeliver, so the UNIQUE index makes both the call upsert and the
-- projected message idempotent exactly like the message path.
--
-- The route's service-role client is the only writer (Meta traffic has
-- no user session). Reads keep the ordinary account-member scoping.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

CREATE TABLE IF NOT EXISTS whatsapp_calls (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  phone_number_id  text,
  call_id          text NOT NULL,
  -- The WhatsApp user on the other end. Their phone number ("wa_id")
  -- may be absent when the user has adopted a username.
  wa_id            text,
  contact_id       uuid REFERENCES contacts(id) ON DELETE SET NULL,
  conversation_id  uuid REFERENCES conversations(id) ON DELETE SET NULL,
  direction        text NOT NULL
    CHECK (direction IN ('USER_INITIATED', 'BUSINESS_INITIATED')),
  -- Meta's vocabulary is still growing; final values ("Completed",
  -- "Failed", "Not Answered", …) and interim ones (RINGING / ACCEPTED /
  -- REJECTED) all land here. Free text, checked only by the route.
  status           text,
  start_time       timestamptz,
  end_time         timestamptz,
  duration_seconds integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (call_id)
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_calls_account_created
  ON whatsapp_calls(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_whatsapp_calls_conversation
  ON whatsapp_calls(conversation_id);

GRANT SELECT ON public.whatsapp_calls TO authenticated, service_role;
GRANT INSERT, UPDATE, DELETE ON public.whatsapp_calls TO service_role;

ALTER TABLE whatsapp_calls ENABLE ROW LEVEL SECURITY;

-- Same visibility rule as conversations (040): members of the account
-- the call belongs to. The inbox renders calls through the projected
-- message rows; this policy keeps the canonical rows inspectable
-- (query editor, dashboards, future call list UI) without widening.
DROP POLICY IF EXISTS whatsapp_calls_select ON whatsapp_calls;
CREATE POLICY whatsapp_calls_select ON whatsapp_calls FOR SELECT
  USING (is_account_member(account_id));

-- ------------------------------------------------------------
-- Call events also appear in the inbox timeline as projected
-- messages, so the messages.content_type CHECK widens to 'call'.
-- ------------------------------------------------------------
ALTER TABLE messages
  DROP CONSTRAINT IF EXISTS messages_content_type_check;

ALTER TABLE messages
  ADD CONSTRAINT messages_content_type_check
  CHECK (content_type IN (
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive', 'call'
  ));

-- ------------------------------------------------------------
-- And in the webhook event log: the route records every 'calls'-field
-- change with event_type 'call' (047 built that CHECK).
-- ------------------------------------------------------------
ALTER TABLE whatsapp_webhook_logs
  DROP CONSTRAINT IF EXISTS whatsapp_webhook_logs_event_type_check;

ALTER TABLE whatsapp_webhook_logs
  ADD CONSTRAINT whatsapp_webhook_logs_event_type_check
  CHECK (event_type IN ('message', 'status', 'template', 'verification', 'error', 'call'));
