-- ============================================================
-- 059_messages_agent_insert_only.sql
--
-- Ported from upstream ArnasDon/wacrm 066_messages_agent_insert_only.sql.
--
-- Clients may only INSERT their own agent messages (sender_type 'agent',
-- sender_id = themselves) into a conversation they can access; every
-- other message write (customer rows, status changes, edits, deletes)
-- is server-only (service role). Before this an agent could forge a
-- "customer" message or rewrite delivery state through the Data API.
--
-- Fork-specific: the insert check keeps 040's per-member conversation
-- visibility (can_access_conversation), which upstream does not have.
-- ============================================================

DROP POLICY IF EXISTS "Service role can insert messages" ON messages;
DROP POLICY IF EXISTS messages_modify ON messages;
DROP POLICY IF EXISTS messages_insert_own_agent ON messages;

CREATE POLICY messages_insert_own_agent ON messages
  FOR INSERT TO authenticated
  WITH CHECK (
    sender_type = 'agent'
    AND sender_id = auth.uid()
    AND EXISTS (
      SELECT 1 FROM conversations c
      WHERE c.id = messages.conversation_id
        AND is_account_member(c.account_id, 'agent')
        AND can_access_conversation(c.account_id, c.assigned_agent_id)
    )
  );

REVOKE UPDATE, DELETE ON messages FROM anon, authenticated;
