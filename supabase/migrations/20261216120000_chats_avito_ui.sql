/*
 * chats: метаданные для списка диалогов в стиле Авито.
 *
 * Поля заполняет avito-sync из GET /messenger/v2/accounts/{user_id}/chats:
 *   users[].name / avatar, context.value.title / price_string / images,
 *   last_message.content / created, messages[].is_read / read.
 *
 * Идемпотентно: можно применять повторно, существующие данные не удаляются.
 */

ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS item_title text;
ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS price integer;
ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS item_image_url text;
ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS buyer_avatar_url text;
ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS last_message_text text;
ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS last_message_at timestamptz;
ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS unread_count integer NOT NULL DEFAULT 0;
ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS buyer_online boolean NOT NULL DEFAULT false;
ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS last_message_read boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_chats_last_message
  ON public.chats(last_message_at DESC NULLS LAST);
