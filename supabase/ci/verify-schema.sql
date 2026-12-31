-- Post-migration assertions for the CI job in
-- `.github/workflows/migrations.yml`.
--
-- `supabase db reset` already fails on any statement Postgres rejects,
-- so this is not about syntax. It's about the quieter failure: a
-- migration that applies cleanly and does nothing. Every DDL statement
-- in this repo is guarded with IF NOT EXISTS / ON CONFLICT so the files
-- can be re-run safely, and that same guard turns a typo'd object name
-- into a silent no-op with a green checkmark.
--
-- Keep this thin. It is a smoke test for "did the migrations actually
-- build the schema", not a spec of it — asserting every column here
-- would just be the migrations restated in a second place, drifting.
DO $$
BEGIN
  -- The core tables, from 001.
  IF to_regclass('public.messages') IS NULL THEN
    RAISE EXCEPTION 'public.messages is missing — migrations did not apply';
  END IF;
  IF to_regclass('public.whatsapp_config') IS NULL THEN
    RAISE EXCEPTION 'public.whatsapp_config is missing — migrations did not apply';
  END IF;

  -- Supabase provides the storage schema; migrations 016/020/023 write
  -- to it. If it is absent the bucket migrations silently accomplish
  -- nothing, which is precisely the case a plain "no errors" run hides.
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE EXCEPTION
      'storage.buckets is missing — the storage schema was not available when the bucket migrations ran';
  END IF;

  -- Buckets are UPSERTed, so their absence means the INSERT never ran.
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'chat-media') THEN
    RAISE EXCEPTION 'the chat-media bucket row was not created (migration 023)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'flow-media') THEN
    RAISE EXCEPTION 'the flow-media bucket row was not created (migration 016)';
  END IF;

  -- Account scoping (017) is load-bearing for every RLS policy.
  IF to_regclass('public.accounts') IS NULL THEN
    RAISE EXCEPTION 'public.accounts is missing — migration 017 did not apply';
  END IF;

  -- Conversation scoping (040). Asserted because it is a security
  -- boundary: if the column is missing the policy below silently
  -- degrades, and if the policy never got rewritten every member
  -- keeps seeing every thread. Both fail open, which is the failure
  -- mode worth a check.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'profiles'
      AND column_name = 'can_view_all_conversations'
  ) THEN
    RAISE EXCEPTION
      'profiles.can_view_all_conversations is missing — migration 040 did not apply';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'conversations'
      AND policyname = 'conversations_select'
      AND qual LIKE '%can_access_conversation%'
  ) THEN
    RAISE EXCEPTION
      'conversations_select does not apply can_access_conversation — migration 040 did not rewrite the policy';
  END IF;

  -- Ollama support (041). The CHECK widening is the load-bearing half:
  -- without it a save is rejected by the database after the model call
  -- has already been made and paid for.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'ai_configs'
      AND column_name = 'base_url'
  ) THEN
    RAISE EXCEPTION
      'ai_configs.base_url is missing — migration 041 did not apply';
  END IF;

  BEGIN
    INSERT INTO ai_configs (account_id, provider, model)
    VALUES ('00000000-0000-0000-0000-000000000000', 'ollama', 'probe');
    RAISE EXCEPTION
      'inserting a config for a non-existent account succeeded — the account_id FK is missing';
  EXCEPTION
    WHEN foreign_key_violation THEN
      NULL;  -- reached the FK, so the provider CHECK and the nullable
             -- api_key both accepted the row. That is what we are testing.
    WHEN check_violation THEN
      RAISE EXCEPTION
        'the ai_configs provider CHECK still rejects ''ollama'' — migration 041 did not widen it';
    WHEN not_null_violation THEN
      RAISE EXCEPTION
        'ai_configs.api_key is still NOT NULL — migration 041 did not drop it';
  END;

  -- Branding (043). Both columns are nullable and purely additive, so
  -- the only failure mode is the migration not running at all — which
  -- would surface as the settings form erroring on a column that isn't
  -- there.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'accounts'
      AND column_name = 'brand_name'
  ) THEN
    RAISE EXCEPTION 'accounts.brand_name is missing — migration 043 did not apply';
  END IF;

  -- Multi-business membership (045). The backfill is the half that
  -- fails silently: the table can exist and be empty, in which case
  -- is_account_member returns false for everyone and the entire app
  -- goes dark rather than erroring.
  IF to_regclass('public.account_members') IS NULL THEN
    RAISE EXCEPTION 'public.account_members is missing — migration 045 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.account_id IS NOT NULL
      AND p.account_role IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM account_members m
        WHERE m.user_id = p.user_id AND m.account_id = p.account_id
      )
  ) THEN
    RAISE EXCEPTION
      'a profile with an account has no matching account_members row — migration 045 backfill did not run';
  END IF;

  -- Create business (046). A function absent from the schema surfaces
  -- as a loud API error, so the quiet half is the GRANT: EXECUTE revoked
  -- for the browser role would turn the sidebar's create button into a
  -- refusal for every single-business user on their first click.
  IF to_regprocedure('public.create_account(text)') IS NULL THEN
    RAISE EXCEPTION
      'public.create_account(text) is missing — migration 046 did not apply';
  END IF;
  IF NOT has_function_privilege(
    'authenticated', 'public.create_account(text)', 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'authenticated lacks EXECUTE on create_account — migration 046 grants did not apply';
  END IF;

  -- Webhook event log (047). The table alone isn't enough: the panel's
  -- live feed depends on the realtime publication, and that DO block is
  -- IF NOT EXISTS-guarded — otherwise Meta traffic lands, the table
  -- fills, and the panel still looks dead.
  IF to_regclass('public.whatsapp_webhook_logs') IS NULL THEN
    RAISE EXCEPTION
      'public.whatsapp_webhook_logs is missing — migration 047 did not apply';
  END IF;
  IF to_regprocedure('public.is_account_admin_any()') IS NULL THEN
    RAISE EXCEPTION
      'public.is_account_admin_any() is missing — migration 047 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND tablename = 'whatsapp_webhook_logs'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_webhook_logs is not in the supabase_realtime publication — migration 047 did not add it';
  END IF;

  -- Per-account Meta App Secret (048). The webhook route's signature
  -- check reads this column; if it is missing, numbers connected
  -- through a second Meta app fail HMAC verification again — the
  -- exact drop the event panel exists to expose.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'whatsapp_config'
      AND column_name = 'meta_app_secret'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_config.meta_app_secret is missing — migration 048 did not apply';
  END IF;

  -- Template uniqueness per account (049). The wrong-key failure is
  -- the loudest of them: the old per-user key + the new RLS meant a
  -- member of two businesses could break the SECOND business's save
  -- after Meta had already accepted it. Only the new key existing is
  -- not proof — the legacy one must actually be gone (both IF NOT
  -- EXISTS-guarded DDL would coexist silently).
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.message_templates'::regclass
      AND conname = 'message_templates_account_name_language_key'
  ) THEN
    RAISE EXCEPTION
      'message_templates_account_name_language_key is missing — migration 049 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE indexname = 'message_templates_user_name_language_key'
  ) THEN
    RAISE EXCEPTION
      'the legacy per-user template key still exists — migration 049 did not drop it';
  END IF;

  -- Reply suggestions (044). The widened usage-mode CHECK is the half
  -- that fails quietly: the tokens get bought and only the log INSERT
  -- is rejected, so the spend happens and nothing records it.
  BEGIN
    INSERT INTO ai_usage_log (account_id, mode, provider, model)
    VALUES ('00000000-0000-0000-0000-000000000000', 'suggestions', 'openai', 'probe');
    RAISE EXCEPTION
      'inserting usage for a non-existent account succeeded — the account_id FK is missing';
  EXCEPTION
    WHEN foreign_key_violation THEN
      NULL;  -- reached the FK, so the mode CHECK accepted 'suggestions'.
    WHEN check_violation THEN
      RAISE EXCEPTION
        'ai_usage_log still rejects mode = ''suggestions'' — migration 044 did not widen the CHECK';
  END;

  -- Call tracking (052): table + the widened content_type CHECK that
  -- lets terminated calls project into the timeline as messages.
  IF to_regclass('public.whatsapp_calls') IS NULL THEN
    RAISE EXCEPTION 'public.whatsapp_calls is missing — migration 052 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.messages'::regclass
      AND pg_get_constraintdef(oid) LIKE '%''call''%'
  ) THEN
    RAISE EXCEPTION
      'messages_content_type_check does not allow ''call'' — migration 052 CHECK widening did not apply';
  END IF;

  -- Browser call answering (053): offer SDP + claim columns.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_calls'
      AND column_name = 'answered_by'
  ) THEN
    RAISE EXCEPTION 'whatsapp_calls.answered_by is missing — migration 053 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND cmd IN ('SELECT', 'ALL')
      AND (roles && ARRAY['public', 'anon']::name[])
      AND (qual LIKE '%avatars%' OR qual LIKE '%flow-media%' OR qual LIKE '%chat-media%')
  ) THEN
    RAISE EXCEPTION
      'a storage SELECT policy on avatars/flow-media/chat-media still applies to anon — migration 043 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd = 'SELECT'
      AND roles = ARRAY['authenticated']::name[]
      AND policyname IN (
        'Users can read their own avatar',
        'Members can read flow media',
        'Members can read chat media'
      )
  ) <> 3 THEN
    RAISE EXCEPTION
      'the scoped storage SELECT policies are missing — migration 043 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY[
      'public._bcast_bump(uuid,text,integer)',
      'public.recompute_broadcast_counts(uuid)',
      'public.claim_ai_reply_slot(uuid,integer)',
      'public.record_webhook_failure(uuid,integer)',
      'public.merge_duplicate_contacts()',
      'public.merge_duplicate_conversations()'
    ]::regprocedure[]) AS f(fn)
    WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
       OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f.fn, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION
      'an internal SECURITY DEFINER function is still executable by anon/authenticated — migration 044 did not apply';
  END IF;


  -- Tenant write paths (059/060/061, ported from upstream 066/067/068).
  IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'messages' AND policyname = 'messages_modify') THEN
    RAISE EXCEPTION 'messages_modify still exists — migration 059 did not apply';
  END IF;
  IF has_table_privilege('authenticated', 'public.whatsapp_config', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.whatsapp_config', 'INSERT') THEN
    RAISE EXCEPTION 'authenticated can still write whatsapp_config directly — migration 060 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'deals_enforce_pipeline_account') THEN
    RAISE EXCEPTION 'deals_enforce_pipeline_account trigger is missing — migration 061 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM storage.buckets
    WHERE id IN ('avatars', 'flow-media', 'chat-media')
  ) <> 3 THEN
    RAISE EXCEPTION 'the avatars, flow-media and chat-media bucket rows are not all present';
  END IF;
  IF EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id IN ('avatars', 'flow-media', 'chat-media')
      AND public IS DISTINCT FROM FALSE
  ) THEN
    RAISE EXCEPTION 'a media bucket is still public — migration 065 did not apply';
  END IF;
  IF public.storage_media_proxy_url(
       'https://ci.example.supabase.co/storage/v1/object/public/chat-media/account-11111111-2222-3333-4444-555555555555/1700000000000-photo.png'
     ) IS DISTINCT FROM
       '/api/media/chat-media/account-11111111-2222-3333-4444-555555555555/1700000000000-photo.png'
     OR public.storage_media_proxy_url('https://cdn.example.com/photo.png')
       IS DISTINCT FROM 'https://cdn.example.com/photo.png' THEN
    RAISE EXCEPTION 'storage_media_proxy_url does not rewrite public bucket URLs — migration 065 did not apply';
  END IF;
  IF (
    SELECT COUNT(DISTINCT tgrelid) FROM pg_trigger
    WHERE tgname = 'normalize_storage_media_urls'
      AND tgrelid IN (
        'public.messages'::regclass,
        'public.profiles'::regclass,
        'public.message_templates'::regclass,
        'public.flow_nodes'::regclass
      )
  ) <> 4 THEN
    RAISE EXCEPTION 'normalize_storage_media_urls triggers are missing — migration 065 did not apply';
  END IF;

  -- 066: every inbox send writes messages.send_request, so without the
  -- column every send fails at the insert.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name = 'send_request'
  ) THEN
    RAISE EXCEPTION 'messages.send_request is missing — migration 066 did not apply';
  END IF;

  RAISE NOTICE 'schema verification passed';
END
$$;

-- Two things this file has already been burned by, both verified in CI
-- rather than assumed:
--
-- 1. It must contain EXACTLY ONE statement. `supabase db query --file`
--    sends the whole file as a prepared statement, and a second
--    top-level statement fails with the distinctly unhelpful "cannot
--    insert multiple commands into a prepared statement" (commit
--    f91a6c8). Add assertions INSIDE the DO block above; do not append
--    a second one.
--
-- 2. A RAISE in here really does fail the job. A deliberately false
--    assertion (commit 42c7db0, run 31579334056) surfaced as
--    `failed to execute query: error: ...` and exited 1. This is not a
--    decorative green tick.
