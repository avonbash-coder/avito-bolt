-- Корзина чатов.
--
-- Удаление чата больше не стирает его сразу: чат получает deleted_at и
-- уходит в корзину. Сообщения, объявление и лиды остаются в базе, пока
-- пользователь не нажмёт «Удалить навсегда».
--
-- Если покупатель напишет в чат из корзины, avito-sync снимает deleted_at
-- и чат сам возвращается в список.
--
-- Блокировку повторного импорта через ignored_chats убираем: после
-- «Удалить навсегда» покупатель должен иметь возможность вернуться.

ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS deleted_reason text;

CREATE INDEX IF NOT EXISTS idx_chats_deleted_at
  ON public.chats (deleted_at)
  WHERE deleted_at IS NOT NULL;

-- Нужна старому APK для списка «Показать удалённые». Новые удаления сюда
-- не пишут, таблица остаётся пустой.
CREATE TABLE IF NOT EXISTS public.ignored_chats (
  avito_chat_id text PRIMARY KEY,
  ignored_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.ignored_chats ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ignored_chats TO service_role;

DROP TRIGGER IF EXISTS block_ignored_chat_insert ON public.chats;
DROP FUNCTION IF EXISTS public.rpc_block_ignored_chat();
DROP FUNCTION IF EXISTS public.rpc_restore_chat(text);

CREATE OR REPLACE FUNCTION public.rpc_trash_chat(p_chat_id uuid, p_reason text DEFAULT 'manual')
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH trashed AS (
    UPDATE public.chats
    SET deleted_at = now(),
        deleted_reason = coalesce(nullif(p_reason, ''), 'manual')
    WHERE id = p_chat_id AND deleted_at IS NULL
    RETURNING id
  )
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM trashed)
      THEN jsonb_build_object('trashed', true, 'chatId', p_chat_id)
    ELSE jsonb_build_object('trashed', false, 'reason', 'not_found_or_already_trashed')
  END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_restore_chat(p_chat_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH target AS (
    SELECT avito_chat_id FROM public.chats WHERE id = p_chat_id
  ),
  restored AS (
    UPDATE public.chats
    SET deleted_at = NULL, deleted_reason = NULL
    WHERE id = p_chat_id AND deleted_at IS NOT NULL
    RETURNING 1
  ),
  cleared AS (
    DELETE FROM public.ignored_chats
    WHERE avito_chat_id IN (SELECT avito_chat_id FROM target)
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM restored);
$$;

CREATE OR REPLACE FUNCTION public.rpc_purge_chat(p_chat_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_exists boolean;
  v_deleted_leads integer := 0;
BEGIN
  SELECT true INTO v_exists FROM public.chats WHERE id = p_chat_id;
  IF v_exists IS NOT TRUE THEN
    RETURN jsonb_build_object('purged', false, 'reason', 'not_found');
  END IF;

  -- Лиды удаляем до чата: у leads.chat_id стоит ON DELETE SET NULL.
  DELETE FROM public.leads WHERE chat_id = p_chat_id;
  GET DIAGNOSTICS v_deleted_leads = ROW_COUNT;

  DELETE FROM public.chats WHERE id = p_chat_id;

  RETURN jsonb_build_object('purged', true, 'deletedLeads', v_deleted_leads);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_cleanup_old_chats(p_days integer DEFAULT 90)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH trashed AS (
    UPDATE public.chats
    SET deleted_at = now(),
        deleted_reason = 'cleanup'
    WHERE avito_chat_id IS NOT NULL
      AND deleted_at IS NULL
      AND coalesce(last_message_at, updated_at, created_at) < now() - make_interval(days => greatest(p_days, 1))
      AND status <> 'lead'
      AND needs_attention = false
    RETURNING id
  )
  SELECT count(*)::integer FROM trashed;
$$;

-- Старый APK вызывает deleteChat → rpc_delete_chat. Теперь это мягкое удаление.
CREATE OR REPLACE FUNCTION public.rpc_delete_chat(p_chat_id uuid)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.rpc_trash_chat(p_chat_id, 'manual');
$$;

-- Старый APK вызывает restoreChat с avitoChatId. Новый APK использует
-- rpc_restore_chat(uuid). Эта функция чистит старую пометку.
CREATE OR REPLACE FUNCTION public.rpc_restore_ignored_chat(p_avito_chat_id text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH cleared AS (
    DELETE FROM public.ignored_chats
    WHERE avito_chat_id = p_avito_chat_id
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM cleared);
$$;

REVOKE ALL ON FUNCTION public.rpc_trash_chat(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_restore_chat(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_purge_chat(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_cleanup_old_chats(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_delete_chat(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_restore_ignored_chat(text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.rpc_trash_chat(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_restore_chat(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_purge_chat(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_cleanup_old_chats(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_delete_chat(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_restore_ignored_chat(text) TO service_role;

-- Старые пометки больше не блокируют покупателей.
DELETE FROM public.ignored_chats;

NOTIFY pgrst, 'reload schema';
