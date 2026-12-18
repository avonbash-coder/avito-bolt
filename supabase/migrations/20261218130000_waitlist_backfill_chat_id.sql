-- Связываем старые записи листа ожидания с чатами по имени покупателя.
-- Нужно для записей, созданных до появления waitlist.chat_id: иначе кнопка
-- «Открыть чат в приложении» не знает, какой диалог открывать.
-- Обновляются только строки без chat_id; данные не удаляются.

UPDATE public.waitlist AS w
SET chat_id = c.id
FROM (
  SELECT DISTINCT ON (lower(btrim(buyer_name)))
    id,
    lower(btrim(buyer_name)) AS name_key
  FROM public.chats
  WHERE avito_chat_id IS NOT NULL
  ORDER BY lower(btrim(buyer_name)), updated_at DESC
) AS c
WHERE w.chat_id IS NULL
  AND lower(btrim(w.name)) = c.name_key;
