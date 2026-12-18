-- Сканер делит будущие обращения на лист ожидания, отложенную покупку и follow-up.
ALTER TABLE public.waitlist
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'waitlist';

ALTER TABLE public.waitlist DROP CONSTRAINT IF EXISTS waitlist_kind_check;
ALTER TABLE public.waitlist
  ADD CONSTRAINT waitlist_kind_check CHECK (kind IN ('waitlist', 'deferred', 'follow_up'));
