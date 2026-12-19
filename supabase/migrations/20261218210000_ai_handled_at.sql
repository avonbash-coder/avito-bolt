-- Логика B: ИИ не отвечает мгновенно и не плодит черновики.
-- ai_handled_at — ИИ уже разобрал это сообщение покупателя.
-- seller_active_at — продавец в чате, ИИ не вмешивается.
alter table public.chats add column if not exists ai_handled_at timestamptz;
alter table public.chats add column if not exists seller_active_at timestamptz;

-- Старые черновики удаляем: новый черновик создаётся только когда ИИ не уверен.
delete from public.messages where status = 'draft';

notify pgrst, 'reload schema';
