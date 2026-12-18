-- ИИ больше не создаёт черновики. Чат помечается ai_handled_at, чтобы
-- синхронизация не вызывала ИИ повторно на то же сообщение покупателя.
alter table public.chats add column if not exists ai_handled_at timestamptz;

-- Старые черновики больше не нужны: ответ либо отправлен, либо ждёт продавца.
delete from public.messages where status = 'draft';

notify pgrst, 'reload schema';
