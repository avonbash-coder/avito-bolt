-- Импортированные из Авито исходящие сообщения раньше попадали в messages
-- без status и получали DEFAULT 'draft'. Это реальные отправленные сообщения,
-- а не черновики ИИ. У черновиков ИИ всегда заполнен confidence, у импорта — нет.
UPDATE public.messages
SET status = 'sent',
    role = 'seller',
    send_error = NULL
WHERE role = 'assistant'
  AND status = 'draft'
  AND confidence IS NULL
  AND avito_message_id IS NULL
  AND chat_id IN (SELECT id FROM public.chats WHERE avito_chat_id IS NOT NULL);
