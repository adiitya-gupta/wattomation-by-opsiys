-- ============================================================
-- 057_inbound_wamid_reply_dedup.sql
--
-- Prevent double bot/AI replies per inbound Meta message ID (wamid)
-- without suppressing legitimate repeated reply text for new customer
-- messages. Failed outbound sends (status = 'failed') do not occupy
-- the uniqueness slot.
-- ============================================================

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS replied_to_wamid TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_bot_replied_to_wamid
  ON public.messages(conversation_id, replied_to_wamid)
  WHERE replied_to_wamid IS NOT NULL
    AND sender_type = 'bot'
    AND status <> 'failed';

NOTIFY pgrst, 'reload schema';
