-- Ported from upstream ArnasDon/wacrm 064_explicit_api_grants.sql (renumbered 058).
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role;

REVOKE UPDATE ON notifications FROM authenticated;
GRANT UPDATE (read_at) ON notifications TO authenticated;
REVOKE ALL ON TABLE pending_message_statuses FROM anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO authenticated, service_role;

-- ------------------------------------------------------------
-- Fork-specific: re-narrow the tables this fork's own migrations
-- deliberately left read-only for clients. The blanket grant above
-- would otherwise hand `authenticated` INSERT/UPDATE/DELETE on them
-- (hosted Supabase already did, via its default privileges). Every
-- writer of these tables is a service-role path (webhook, calls route,
-- flow send/submission).
-- ------------------------------------------------------------
REVOKE INSERT, UPDATE, DELETE ON public.whatsapp_webhook_logs FROM authenticated, anon;
REVOKE INSERT, UPDATE, DELETE ON public.whatsapp_flow_tokens FROM authenticated, anon;
REVOKE INSERT, UPDATE, DELETE ON public.whatsapp_flow_responses FROM authenticated, anon;
REVOKE INSERT, UPDATE, DELETE ON public.whatsapp_calls FROM authenticated, anon;
