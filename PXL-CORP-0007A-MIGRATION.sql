-- PXL-CORP-0007A — independent, monitoring only. No CRM / Gmail / stock mutations.
BEGIN;
CREATE TABLE IF NOT EXISTS public.pxl_corp_prospects (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 company_name text NOT NULL CHECK(length(company_name) BETWEEN 1 AND 200),
 email text NOT NULL UNIQUE CHECK(email=lower(btrim(email))),
 sector text NOT NULL DEFAULT '', region text NOT NULL DEFAULT '', source_url text,
 lead_score integer NOT NULL DEFAULT 0 CHECK(lead_score BETWEEN 0 AND 100),
 status text NOT NULL DEFAULT 'research' CHECK(status IN ('research','verified','draft_ready','approved','sent','replied','interested','closed','converted','bounced','do_not_contact')),
 cc text NOT NULL DEFAULT 'contact@pixelsolusindo.com' CHECK(cc='contact@pixelsolusindo.com'),
 checklist jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(checklist)='object'),
 notes text NOT NULL DEFAULT '', followup_date date,
 draft_id text, message_id text, thread_id text, crm_reference text,
 sent_at timestamptz, replied_at timestamptz,
 updated_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(), revision integer NOT NULL DEFAULT 1 CHECK(revision>0)
);
CREATE TABLE IF NOT EXISTS public.pxl_corp_history (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 prospect_id uuid NOT NULL REFERENCES public.pxl_corp_prospects(id),
 revision integer NOT NULL, actor text NOT NULL, action text NOT NULL,
 snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(prospect_id,revision)
);
CREATE INDEX IF NOT EXISTS pxl_corp_status_idx ON public.pxl_corp_prospects(status,followup_date);
CREATE INDEX IF NOT EXISTS pxl_corp_history_idx ON public.pxl_corp_history(prospect_id,revision DESC);
CREATE OR REPLACE FUNCTION public.pxl_corp_stamp() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 NEW.revision=OLD.revision+1; NEW.updated_at=now(); RETURN NEW;
END; $$;
CREATE OR REPLACE FUNCTION public.pxl_corp_audit() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 INSERT INTO public.pxl_corp_history(prospect_id,revision,actor,action,snapshot)
 VALUES(NEW.id,NEW.revision,NEW.updated_by,CASE WHEN TG_OP='INSERT' THEN 'created' ELSE 'updated' END,to_jsonb(NEW)); RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS pxl_corp_stamp_trigger ON public.pxl_corp_prospects;
CREATE TRIGGER pxl_corp_stamp_trigger BEFORE UPDATE ON public.pxl_corp_prospects FOR EACH ROW EXECUTE FUNCTION public.pxl_corp_stamp();
DROP TRIGGER IF EXISTS pxl_corp_audit_trigger ON public.pxl_corp_prospects;
CREATE TRIGGER pxl_corp_audit_trigger AFTER INSERT OR UPDATE ON public.pxl_corp_prospects FOR EACH ROW EXECUTE FUNCTION public.pxl_corp_audit();
ALTER TABLE public.pxl_corp_prospects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pxl_corp_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pxl_corp_prospects,public.pxl_corp_history FROM PUBLIC;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON public.pxl_corp_prospects,public.pxl_corp_history FROM anon; END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON public.pxl_corp_prospects,public.pxl_corp_history FROM authenticated; END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
 GRANT SELECT,INSERT,UPDATE ON public.pxl_corp_prospects TO service_role;
 GRANT SELECT,INSERT ON public.pxl_corp_history TO service_role;
 GRANT USAGE,SELECT ON SEQUENCE public.pxl_corp_history_id_seq TO service_role;
 DROP POLICY IF EXISTS pxl_corp_service_access ON public.pxl_corp_prospects;
 CREATE POLICY pxl_corp_service_access ON public.pxl_corp_prospects FOR ALL TO service_role USING (true) WITH CHECK (true);
 DROP POLICY IF EXISTS pxl_corp_history_service_read ON public.pxl_corp_history;
 CREATE POLICY pxl_corp_history_service_read ON public.pxl_corp_history FOR SELECT TO service_role USING (true);
 DROP POLICY IF EXISTS pxl_corp_history_service_insert ON public.pxl_corp_history;
 CREATE POLICY pxl_corp_history_service_insert ON public.pxl_corp_history FOR INSERT TO service_role WITH CHECK (true);
 END IF;
END $$;
COMMIT;
NOTIFY pgrst,'reload schema';
