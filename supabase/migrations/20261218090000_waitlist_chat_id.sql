-- Сканирование чатов создаёт записи листа ожидания из конкретного диалога.
-- chat_id позволяет открыть этот диалог внутри приложения, а не внешнюю 404-ссылку.
ALTER TABLE public.waitlist
  ADD COLUMN IF NOT EXISTS chat_id uuid REFERENCES public.chats(id) ON DELETE SET NULL;
