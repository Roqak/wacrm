-- ============================================================
-- 066_message_send_request.sql
--
-- Retry for failed outbound messages.
--
-- `send_request` keeps the original send parameters of an agent
-- message (type, text, media link, template name + language + params,
-- interactive payload, reply target), so a failed send can be retried
-- exactly as it was first sent. A template's variables aren't
-- recoverable from the stored rendered body, which is why this exists.
--
-- Written by the send core (lib/whatsapp/send-message.ts) on every
-- inbox send, and on sends Meta rejected outright, which are now saved
-- with status 'failed' instead of vanishing. Read by
-- POST /api/whatsapp/messages/[id]/retry. Null on older rows and on
-- non-agent messages; those can't be retried.
--
-- Additive and nullable: safe to apply before deploying the code.
-- ============================================================

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS send_request JSONB;

COMMENT ON COLUMN messages.send_request IS
  'Original send parameters of an agent message, used to retry a failed send. Null when not retryable.';
