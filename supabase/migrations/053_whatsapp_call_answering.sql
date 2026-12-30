-- ============================================================
-- 053_whatsapp_call_answering.sql — answer WhatsApp calls in the browser
--
-- 052 recorded calls only. Once Calling is enabled on a number, inbound
-- calls ring the Cloud API rather than a phone, so a call nobody can
-- answer always ends as "Missed call". This migration adds what the
-- dashboard needs to answer them over WebRTC from the agent's browser:
--
--   sdp_offer    the customer's SDP offer from the Call Connect webhook.
--                The answering browser feeds it to RTCPeerConnection and
--                sends its SDP answer back through /api/whatsapp/calls
--                (pre_accept → accept). Readable by account members via
--                the existing SELECT policy — it is per-call session
--                data, useless once the call ends.
--   answered_by  the agent who claimed the call (answered or declined).
--                Claimed with a conditional UPDATE … WHERE answered_by
--                IS NULL so two agents cannot both answer; the UPDATE
--                also tells every other ringing tab to stop.
--   answered_at  when the claim was made.
--
-- whatsapp_calls joins the supabase_realtime publication so ringing
-- tabs see the INSERT (connect), the claim UPDATE and the terminate
-- UPDATE. Realtime applies the whatsapp_calls SELECT policy (members
-- of the call's account) per subscriber.
--
-- The webhook (service role) and the calls route (service role, after
-- an agent role check) remain the only writers.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

ALTER TABLE whatsapp_calls ADD COLUMN IF NOT EXISTS sdp_offer text;
ALTER TABLE whatsapp_calls
  ADD COLUMN IF NOT EXISTS answered_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE whatsapp_calls ADD COLUMN IF NOT EXISTS answered_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND tablename = 'whatsapp_calls'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE whatsapp_calls;
  END IF;
END
$$;
