-- Ported from upstream ArnasDon/wacrm 067_whatsapp_config_identity_server_only.sql (renumbered 060).
-- whatsapp_config is written only by server routes (service role) after their own
-- admin check / Meta verification; clients keep just the mirror-media toggle.
REVOKE INSERT, UPDATE ON whatsapp_config FROM anon, authenticated;
GRANT UPDATE (mirror_inbound_media) ON whatsapp_config TO authenticated;
