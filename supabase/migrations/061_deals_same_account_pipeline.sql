-- Ported from upstream ArnasDon/wacrm 068_deals_same_account_pipeline.sql
-- (renumbered 061). A deal's stage and pipeline must belong to the
-- deal's own account. Upstream's file also rebuilds dashboard_overview,
-- a function from its dashboard redesign that this fork does not have;
-- that part is left out.

CREATE OR REPLACE FUNCTION public.enforce_deal_pipeline_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pipeline_stages s
    JOIN pipelines pl ON pl.id = s.pipeline_id
    WHERE s.id = NEW.stage_id
      AND pl.id = NEW.pipeline_id
      AND pl.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'deal stage % does not belong to pipeline % in account %',
      NEW.stage_id, NEW.pipeline_id, NEW.account_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_deal_pipeline_account() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.enforce_deal_pipeline_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS deals_enforce_pipeline_account ON deals;
CREATE TRIGGER deals_enforce_pipeline_account
  BEFORE INSERT OR UPDATE OF account_id, pipeline_id, stage_id ON deals
  FOR EACH ROW EXECUTE FUNCTION public.enforce_deal_pipeline_account();
