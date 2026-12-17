/*
 * Realtime для списка чатов и сообщений.
 *
 * Приложение подписано на postgres_changes таблиц chats и messages
 * (ChatView, бейдж «Чаты», открытый диалог). Без добавления таблиц в
 * публикацию supabase_realtime Supabase не отправляет события, поэтому
 * автосинк обновляет базу, а экран остаётся старым.
 *
 * Идемпотентно: можно применять повторно.
 * Применять в Supabase → SQL Editor.
 */

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    EXECUTE 'CREATE PUBLICATION supabase_realtime';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'chats'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.chats';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'messages'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.messages';
  END IF;
END
$$;

ALTER TABLE public.chats REPLICA IDENTITY FULL;
ALTER TABLE public.messages REPLICA IDENTITY FULL;
