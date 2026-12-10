-- ============================================================
-- 056_broadcast_results_tracking.sql
--
-- Supports rich bulk WhatsApp send tracking, queued state,
-- structured Meta error codes for "Retry failed (fixable only)",
-- and original CSV/XLSX columns for full results export.
-- ============================================================

-- 1. Allow 'queued' status on broadcast_recipients alongside existing states
ALTER TABLE public.broadcast_recipients
  DROP CONSTRAINT IF EXISTS broadcast_recipients_status_check;

ALTER TABLE public.broadcast_recipients
  ADD CONSTRAINT broadcast_recipients_status_check
  CHECK (
    status = ANY (
      ARRAY[
        'pending'::text,
        'queued'::text,
        'sent'::text,
        'delivered'::text,
        'read'::text,
        'replied'::text,
        'failed'::text
      ]
    )
  );

-- 2. Add structured tracking columns to broadcast_recipients (idempotent)
ALTER TABLE public.broadcast_recipients
  ADD COLUMN IF NOT EXISTS error_code INTEGER,
  ADD COLUMN IF NOT EXISTS final_phone TEXT,
  ADD COLUMN IF NOT EXISTS final_message TEXT,
  ADD COLUMN IF NOT EXISTS source_row JSONB,
  ADD COLUMN IF NOT EXISTS message_params JSONB;

-- 3. Index failed rows by broadcast & error code for fixable-only retry
CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_broadcast_status
  ON public.broadcast_recipients(broadcast_id, status, error_code);

-- 4. Refresh PostgREST schema cache immediately
NOTIFY pgrst, 'reload schema';
