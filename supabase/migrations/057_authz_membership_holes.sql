-- ============================================================
-- 057_authz_membership_holes.sql
--
-- Ported from upstream ArnasDon/wacrm 055_authz_membership_holes.sql,
-- rewritten for this fork's multi-business model (045). Upstream reads
-- membership from profiles.account_id / account_role; here those are
-- only the ACTIVE business, so every check below reads account_members
-- instead. Applying upstream's file verbatim would (a) replace 045's
-- multi-business remove_account_member with a single-account one and
-- (b) unassign every conversation whose assignee happened to have a
-- different business active.
--
-- 1. Profiles cannot be inserted by clients. Signup creates them
--    (handle_new_user); a profile-less user could otherwise insert an
--    owner row into any account.
-- 2. chat-media / flow-media writes require agent or above in the
--    business that owns the folder (viewers could upload/overwrite).
-- 3. Conversations can only be assigned to members of their business;
--    a stale assignee is cleared, and no notification is created for a
--    non-member.
-- 4. Removing a member unassigns their conversations in that business.
-- 5. Backfill: clear assignees who are not members of the business.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

-- 1. ----------------------------------------------------------
DROP POLICY IF EXISTS profiles_insert ON public.profiles;

CREATE OR REPLACE FUNCTION public.enforce_profile_privilege_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  -- SECURITY DEFINER RPCs (set_active_account, redeem_invitation, …)
  -- run as postgres and pass straight through.
  IF current_user <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION
      'profiles are created by the signup trigger; they cannot be inserted directly'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.account_role IS DISTINCT FROM OLD.account_role
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
  THEN
    RAISE EXCEPTION
      'account_role and account_id cannot be changed directly; use the account member/invitation RPCs'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_profile_privilege_columns() OWNER TO postgres;

DROP TRIGGER IF EXISTS enforce_profile_privilege_columns ON public.profiles;
CREATE TRIGGER enforce_profile_privilege_columns
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.enforce_profile_privilege_columns();

-- 2. ----------------------------------------------------------
DROP POLICY IF EXISTS "Members can upload flow media" ON storage.objects;
CREATE POLICY "Members can upload flow media"
  ON storage.objects FOR INSERT
  WITH CHECK (bucket_id = 'flow-media' AND EXISTS (
      SELECT 1 FROM public.account_members m
      WHERE m.user_id = auth.uid()
        AND m.role IN ('owner', 'admin', 'agent')
        AND (
          ('account-' || m.account_id::text) = (storage.foldername(name))[1]
          OR auth.uid()::text = (storage.foldername(name))[1]
        )
    ));

DROP POLICY IF EXISTS "Members can update flow media" ON storage.objects;
CREATE POLICY "Members can update flow media"
  ON storage.objects FOR UPDATE
  USING (bucket_id = 'flow-media' AND EXISTS (
      SELECT 1 FROM public.account_members m
      WHERE m.user_id = auth.uid()
        AND m.role IN ('owner', 'admin', 'agent')
        AND (
          ('account-' || m.account_id::text) = (storage.foldername(name))[1]
          OR auth.uid()::text = (storage.foldername(name))[1]
        )
    ))
  WITH CHECK (bucket_id = 'flow-media' AND EXISTS (
      SELECT 1 FROM public.account_members m
      WHERE m.user_id = auth.uid()
        AND m.role IN ('owner', 'admin', 'agent')
        AND (
          ('account-' || m.account_id::text) = (storage.foldername(name))[1]
          OR auth.uid()::text = (storage.foldername(name))[1]
        )
    ));

DROP POLICY IF EXISTS "Members can delete flow media" ON storage.objects;
CREATE POLICY "Members can delete flow media"
  ON storage.objects FOR DELETE
  USING (bucket_id = 'flow-media' AND EXISTS (
      SELECT 1 FROM public.account_members m
      WHERE m.user_id = auth.uid()
        AND m.role IN ('owner', 'admin', 'agent')
        AND (
          ('account-' || m.account_id::text) = (storage.foldername(name))[1]
          OR auth.uid()::text = (storage.foldername(name))[1]
        )
    ));

DROP POLICY IF EXISTS "Members can upload chat media" ON storage.objects;
CREATE POLICY "Members can upload chat media"
  ON storage.objects FOR INSERT
  WITH CHECK (bucket_id = 'chat-media' AND EXISTS (
      SELECT 1 FROM public.account_members m
      WHERE m.user_id = auth.uid()
        AND m.role IN ('owner', 'admin', 'agent')
        AND (
          ('account-' || m.account_id::text) = (storage.foldername(name))[1]
        )
    ));

DROP POLICY IF EXISTS "Members can update chat media" ON storage.objects;
CREATE POLICY "Members can update chat media"
  ON storage.objects FOR UPDATE
  USING (bucket_id = 'chat-media' AND EXISTS (
      SELECT 1 FROM public.account_members m
      WHERE m.user_id = auth.uid()
        AND m.role IN ('owner', 'admin', 'agent')
        AND (
          ('account-' || m.account_id::text) = (storage.foldername(name))[1]
        )
    ))
  WITH CHECK (bucket_id = 'chat-media' AND EXISTS (
      SELECT 1 FROM public.account_members m
      WHERE m.user_id = auth.uid()
        AND m.role IN ('owner', 'admin', 'agent')
        AND (
          ('account-' || m.account_id::text) = (storage.foldername(name))[1]
        )
    ));

DROP POLICY IF EXISTS "Members can delete chat media" ON storage.objects;
CREATE POLICY "Members can delete chat media"
  ON storage.objects FOR DELETE
  USING (bucket_id = 'chat-media' AND EXISTS (
      SELECT 1 FROM public.account_members m
      WHERE m.user_id = auth.uid()
        AND m.role IN ('owner', 'admin', 'agent')
        AND (
          ('account-' || m.account_id::text) = (storage.foldername(name))[1]
        )
    ));

-- 3. ----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_conversation_assignee_membership()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.assigned_agent_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.assigned_agent_id IS NOT DISTINCT FROM OLD.assigned_agent_id
     AND NEW.account_id IS NOT DISTINCT FROM OLD.account_id
  THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1 FROM account_members
    WHERE user_id = NEW.assigned_agent_id
      AND account_id = NEW.account_id
  ) THEN
    RETURN NEW;
  END IF;

  -- Not a member: keep a still-valid previous assignee rather than
  -- silently dropping the thread's owner, else clear it.
  IF TG_OP = 'UPDATE'
     AND NEW.account_id IS NOT DISTINCT FROM OLD.account_id
     AND EXISTS (
       SELECT 1 FROM account_members
       WHERE user_id = OLD.assigned_agent_id
         AND account_id = OLD.account_id
     )
  THEN
    NEW.assigned_agent_id := OLD.assigned_agent_id;
  ELSE
    NEW.assigned_agent_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_conversation_assignee_membership() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.enforce_conversation_assignee_membership() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS enforce_conversation_assignee_membership ON public.conversations;
CREATE TRIGGER enforce_conversation_assignee_membership
  BEFORE INSERT OR UPDATE OF assigned_agent_id, account_id ON public.conversations
  FOR EACH ROW EXECUTE FUNCTION public.enforce_conversation_assignee_membership();

CREATE OR REPLACE FUNCTION public.notify_conversation_assigned()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contact_name TEXT;
  v_actor_name TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.assigned_agent_id IS NULL THEN
      RETURN NEW;
    END IF;
  ELSE
    IF NEW.assigned_agent_id IS NULL
       OR NEW.assigned_agent_id IS NOT DISTINCT FROM OLD.assigned_agent_id THEN
      RETURN NEW;
    END IF;
  END IF;

  -- Skip self-assignment — nothing to notify the agent about.
  IF auth.uid() IS NOT NULL AND auth.uid() = NEW.assigned_agent_id THEN
    RETURN NEW;
  END IF;

  -- Never notify someone outside the conversation's business.
  IF NOT EXISTS (
    SELECT 1 FROM account_members
    WHERE user_id = NEW.assigned_agent_id
      AND account_id = NEW.account_id
  ) THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(NULLIF(name, ''), phone) INTO v_contact_name
  FROM contacts WHERE id = NEW.contact_id;

  IF auth.uid() IS NOT NULL THEN
    SELECT full_name INTO v_actor_name
    FROM profiles WHERE user_id = auth.uid();
  END IF;

  INSERT INTO notifications (
    account_id, user_id, type, conversation_id, contact_id,
    actor_user_id, title, body
  ) VALUES (
    NEW.account_id,
    NEW.assigned_agent_id,
    'conversation_assigned',
    NEW.id,
    NEW.contact_id,
    auth.uid(),
    'New conversation assigned',
    COALESCE(v_actor_name, 'Someone') || ' assigned you a conversation with '
      || COALESCE(v_contact_name, 'a contact')
  );

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Never let a notification failure block the assignment itself.
  RAISE WARNING 'Failed to create assignment notification for conversation %: %', NEW.id, SQLERRM;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.notify_conversation_assigned() OWNER TO postgres;

-- 4. ----------------------------------------------------------
-- 045's multi-business remove_account_member, plus the unassign.
CREATE OR REPLACE FUNCTION public.remove_account_member(
  p_user_id UUID
) RETURNS UUID  -- the account they end up in
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  v_caller_account_id UUID;
  v_caller_role account_role_enum;
  v_target_role account_role_enum;
  v_target_name TEXT;
  v_target_email TEXT;
  v_target_active UUID;
  v_next_account_id UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT account_id, account_role
  INTO v_caller_account_id, v_caller_role
  FROM profiles
  WHERE user_id = auth.uid();

  IF v_caller_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no account' USING ERRCODE = '42501';
  END IF;
  IF v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'This action requires the admin role or higher'
      USING ERRCODE = '42501';
  END IF;
  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Cannot remove yourself; transfer ownership or leave the account instead'
      USING ERRCODE = '22023';
  END IF;

  -- Membership in the CALLER'S account is what is being revoked. An
  -- admin of business A has no say over the target's membership of B.
  SELECT role INTO v_target_role
  FROM account_members
  WHERE user_id = p_user_id AND account_id = v_caller_account_id;

  IF v_target_role IS NULL THEN
    RAISE EXCEPTION 'Target user is not a member of your account'
      USING ERRCODE = '42501';
  END IF;
  IF v_target_role = 'owner' THEN
    RAISE EXCEPTION 'Cannot remove the account owner; transfer ownership first'
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM account_members
  WHERE user_id = p_user_id AND account_id = v_caller_account_id;

  -- Ported (upstream 055): a removed member must not stay assigned to
  -- this business's conversations — they can no longer see them, and
  -- nobody else would pick them up.
  UPDATE conversations
  SET assigned_agent_id = NULL
  WHERE account_id = v_caller_account_id
    AND assigned_agent_id = p_user_id;

  SELECT account_id INTO v_target_active
  FROM profiles WHERE user_id = p_user_id;

  -- Still somewhere else to be? Only relocate them if the business they
  -- were looking at is the one they just lost.
  IF v_target_active IS DISTINCT FROM v_caller_account_id THEN
    RETURN v_target_active;
  END IF;

  SELECT account_id INTO v_next_account_id
  FROM account_members
  WHERE user_id = p_user_id
  ORDER BY created_at
  LIMIT 1;

  IF v_next_account_id IS NULL THEN
    -- Their only membership. Same as before 045: a fresh personal
    -- account so the login still leads somewhere.
    SELECT full_name, email INTO v_target_name, v_target_email
    FROM profiles WHERE user_id = p_user_id;

    INSERT INTO accounts (name, owner_user_id)
    VALUES (
      COALESCE(NULLIF(v_target_name, ''), v_target_email, 'My account'),
      p_user_id
    )
    RETURNING id INTO v_next_account_id;

    INSERT INTO account_members (user_id, account_id, role)
    VALUES (p_user_id, v_next_account_id, 'owner')
    ON CONFLICT (user_id, account_id) DO NOTHING;

    UPDATE profiles
    SET account_id = v_next_account_id, account_role = 'owner'
    WHERE user_id = p_user_id;
  ELSE
    UPDATE profiles
    SET account_id = v_next_account_id,
        account_role = (
          SELECT role FROM account_members
          WHERE user_id = p_user_id AND account_id = v_next_account_id
        )
    WHERE user_id = p_user_id;
  END IF;

  RETURN v_next_account_id;
END;
$fn$;

ALTER FUNCTION public.remove_account_member(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.remove_account_member(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.remove_account_member(UUID) TO authenticated;

-- 5. ----------------------------------------------------------
UPDATE public.conversations c
SET assigned_agent_id = NULL
WHERE c.assigned_agent_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.account_members m
    WHERE m.user_id = c.assigned_agent_id
      AND m.account_id = c.account_id
  );
