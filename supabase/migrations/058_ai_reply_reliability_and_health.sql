-- ============================================================
-- 058_ai_reply_reliability_and_health.sql
--
-- 1. `ai_reply_logs`: durable audit trail for every failed,
--    skipped, or fallback WhatsApp AI reply with its reason.
-- 2. `system_alert_emails`: enforces max 1 alert email per hour
--    per error_type atomically across serverless invocations.
-- 3. `system_health_checks`: stores daily WhatsApp token, AI API,
--    and database health check results.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.ai_reply_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  inbound_wamid TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('failed', 'skipped', 'fallback_sent')),
  error_type TEXT NOT NULL,
  reason TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  fallback_sent BOOLEAN NOT NULL DEFAULT FALSE,
  provider TEXT,
  model TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_reply_logs_account_created
  ON public.ai_reply_logs(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_reply_logs_conv_created
  ON public.ai_reply_logs(conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_reply_logs_error_type_created
  ON public.ai_reply_logs(error_type, created_at DESC);

ALTER TABLE public.ai_reply_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_reply_logs_select ON public.ai_reply_logs;
CREATE POLICY ai_reply_logs_select ON public.ai_reply_logs
  FOR SELECT
  USING (account_id IS NOT NULL AND is_account_member(account_id));

-- Track per-error-type alert email cooldowns atomically (max 1/hour/error_type)
CREATE TABLE IF NOT EXISTS public.system_alert_emails (
  error_type TEXT PRIMARY KEY,
  last_sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_reason TEXT,
  send_count INTEGER NOT NULL DEFAULT 1
);

ALTER TABLE public.system_alert_emails ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.claim_alert_email_slot(
  p_error_type TEXT,
  p_cooldown_seconds INTEGER DEFAULT 3600,
  p_reason TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_claimed TEXT;
BEGIN
  IF p_error_type IS NULL OR length(trim(p_error_type)) = 0 THEN
    RETURN FALSE;
  END IF;

  INSERT INTO public.system_alert_emails (error_type, last_sent_at, last_reason, send_count)
  VALUES (trim(p_error_type), now(), left(coalesce(p_reason, ''), 500), 1)
  ON CONFLICT (error_type) DO UPDATE
    SET last_sent_at = now(),
        last_reason = left(coalesce(EXCLUDED.last_reason, system_alert_emails.last_reason), 500),
        send_count = system_alert_emails.send_count + 1
    WHERE system_alert_emails.last_sent_at <= now() - make_interval(secs => greatest(1, p_cooldown_seconds))
  RETURNING error_type INTO v_claimed;

  RETURN v_claimed IS NOT NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_alert_email_slot(p_error_type TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.system_alert_emails
  WHERE error_type = trim(p_error_type)
    AND send_count <= 1;

  UPDATE public.system_alert_emails
  SET last_sent_at = now() - interval '2 hours'
  WHERE error_type = trim(p_error_type)
    AND send_count > 1;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_alert_email_slot(TEXT, INTEGER, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_alert_email_slot(TEXT, INTEGER, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.release_alert_email_slot(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_alert_email_slot(TEXT) TO service_role;

-- Daily health check history
CREATE TABLE IF NOT EXISTS public.system_health_checks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
  database_ok BOOLEAN NOT NULL,
  whatsapp_ok BOOLEAN NOT NULL,
  ai_ok BOOLEAN NOT NULL,
  summary TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  alert_sent BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_system_health_checks_created
  ON public.system_health_checks(created_at DESC);

ALTER TABLE public.system_health_checks ENABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';
