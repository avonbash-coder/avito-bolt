-- Повторная синхронизация могла создать две копии одного сообщения:
-- старую assistant/draft и новую seller/sent с тем же текстом и временем.
-- Удаляем только дубли; уникальные сообщения и настоящие черновики ИИ
-- (с send_error) остаются.

DELETE FROM public.messages AS a
USING public.messages AS s
WHERE a.chat_id = s.chat_id
  AND a.role = 'assistant'
  AND a.status = 'draft'
  AND s.role = 'seller'
  AND s.status = 'sent'
  AND lower(btrim(a.text)) = lower(btrim(s.text))
  AND a.created_at = s.created_at;

WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY chat_id, lower(btrim(text)), created_at
           ORDER BY id
         ) AS rn
  FROM public.messages
  WHERE role = 'seller'
    AND status = 'sent'
)
DELETE FROM public.messages AS m
USING ranked
WHERE m.id = ranked.id
  AND ranked.rn > 1;

-- Оставшиеся старые реальные исходящие, у которых нет пары seller/sent.
-- confidence/avito_message_id у импорта пустые, а у черновиков ИИ заполнен
-- send_error.
UPDATE public.messages AS m
SET role = 'seller',
    status = 'sent',
    send_error = NULL
FROM public.chats AS c
WHERE m.chat_id = c.id
  AND c.avito_chat_id IS NOT NULL
  AND m.role = 'assistant'
  AND m.status = 'draft'
  AND m.confidence IS NULL
  AND m.avito_message_id IS NULL
  AND coalesce(m.send_error, '') = '';
