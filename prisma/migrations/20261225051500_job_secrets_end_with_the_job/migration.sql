-- Every terminal write, including bulk expiry and cancellation by a domain, must drop the job's secrets.
CREATE FUNCTION vch_forget_job_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('COMPLETED', 'FAILED', 'CANCELLED') AND jsonb_typeof(NEW.payload) = 'object' THEN
    NEW.payload := NEW.payload - 'secrets';
    -- compat(remove by 2027-03-31): queued installs from before sealed payloads carried the template and notice directly.
    IF NEW.type = 'quick_service.lifecycle' AND (TG_OP = 'INSERT' OR OLD.type = NEW.type) THEN
      NEW.payload := NEW.payload - 'template' - 'installNoticeCredentials' - 'installNoticeNotes';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER forget_job_secrets BEFORE INSERT OR UPDATE OF status, payload ON jobs
  FOR EACH ROW EXECUTE FUNCTION vch_forget_job_secrets();
