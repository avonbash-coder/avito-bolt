/*
# ТЗ: второй кабинет Авито, эскалация в чате, уверенность ИИ

1. Новые колонки (таблица `settings`):
- `avito2_client_id` (text) — Client ID кабинета аналитики (второй аккаунт Авито).
- `avito2_client_secret` (text) — Client Secret кабинета аналитики.
- `avito2_user_id` (text) — User ID кабинета аналитики.
- `ai_provider` уже существует; добавляем `ai_provider_options` (text) — не требуется, провайдер выбирается в выпадающем списке из фиксированных значений (изменений нет).

2. Изменённые таблицы:
- `chats`: добавлена колонка `needs_attention` (boolean, default false) — чат требует ответа продавца (эскалация: ИИ не уверен или сложное слово).
- `messages`: добавлена колонка `confidence` (numeric, nullable) — уверенность ИИ в ответе (0..1); заполняется серверной функцией ai-chat.

3. Безопасность:
- RLS уже включён; политики без изменений (single-tenant TO anon, authenticated USING (true)).
- Явные GRANT на новые колонки уже покрыты табличными правами (table-level grants покрывают все колонки).

4. Примечания:
- Миграция идемпотентная: IF NOT EXISTS.
- Обратная совместимость: новые колонки nullable/с дефолтом, старый код не ломается.
*/

ALTER TABLE settings ADD COLUMN IF NOT EXISTS avito2_client_id text NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS avito2_client_secret text NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS avito2_user_id text NOT NULL DEFAULT '';
ALTER TABLE chats ADD COLUMN IF NOT EXISTS needs_attention boolean NOT NULL DEFAULT false;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS confidence numeric;