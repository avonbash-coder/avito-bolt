-- Реальные исходящие сообщения, импортированные до появления messages.status,
-- лежат с ролью assistant и статусом draft. Колонка status была добавлена
-- со значением по умолчанию 'draft', поэтому старые отправленные сообщения
-- выглядели как черновики ИИ.
--
-- Черновики, созданные ai-chat, всегда имеют send_error (причина, почему
-- ответ не отправлен). Старые реальные сообщения его не имеют. Меняем роль
-- на seller и статус на sent только в чатах, привязанных к Авито.

UPDATE public.messages AS m
SET role = 'seller',
    status = 'sent',
    send_error = NULL
FROM public.chats AS c
WHERE m.chat_id = c.id
  AND c.avito_chat_id IS NOT NULL
  AND m.role = 'assistant'
  AND m.status = 'draft'
  AND m.send_error IS NULL;
