-- 1. Тестовые сообщения не должны попадать в реальную историю и синк.
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;

-- 2. Пустая строка не является идентификатором Авито.
UPDATE public.messages
SET avito_message_id = NULL
WHERE avito_message_id IS NOT NULL
  AND btrim(avito_message_id) = '';

UPDATE public.messages
SET avito_message_id = btrim(avito_message_id)
WHERE avito_message_id IS NOT NULL
  AND avito_message_id <> btrim(avito_message_id);

-- 3. Идентификатор сообщения уникален внутри чата. Глобальный частичный
-- индекс заменяем композитным: Avito не гарантирует глобальную уникальность.
DROP INDEX IF EXISTS public.messages_avito_message_id_key;

CREATE UNIQUE INDEX IF NOT EXISTS messages_chat_avito_message_id_key
  ON public.messages (chat_id, avito_message_id);
