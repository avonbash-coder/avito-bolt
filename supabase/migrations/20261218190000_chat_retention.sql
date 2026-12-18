/*
 * Хранение чатов:
 *   - ignored_chats — удалённые вручную avito_chat_id, которые синк не должен
 *     импортировать снова;
 *   - rpc_delete_chat — атомарно добавляет avito_chat_id в ignored_chats и
 *     удаляет локальный чат (сообщения уходят каскадом);
 *   - rpc_cleanup_old_chats — удаляет старые импортированные чаты вместе с их
 *     лидами, не трогая чаты со статусом lead и needs_attention = true;
 *   - rpc_restore_chat — убирает avito_chat_id из ignored_chats.
 *
 * Триггер не даёт синхронизации восстановить удалённый чат, даже если она
 * уже успела получить список из Авито до удаления.
 */

CREATE TABLE IF NOT EXISTS public.ignored_chats (
  avito_chat_id text PRIMARY KEY,
  ignored_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.ignored_chats ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ignored_chats TO service_role;

CREATE OR REPLACE FUNCTION public.rpc_block_ignored_chat()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.avito_chat_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.ignored_chats WHERE avito_chat_id = NEW.avito_chat_id) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS block_ignored_chat_insert ON public.chats;
CREATE TRIGGER block_ignored_chat_insert
  BEFORE INSERT ON public.chats
  FOR EACH ROW
  EXECUTE FUNCTION public.rpc_block_ignored_chat();

CREATE OR REPLACE FUNCTION public.rpc_delete_chat(p_chat_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_avito_chat_id text;
  v_ignored boolean := false;
  v_deleted_leads integer := 0;
BEGIN
  SELECT avito_chat_id INTO v_avito_chat_id
  FROM public.chats
  WHERE id = p_chat_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('deleted', false, 'ignored', false, 'reason', 'not_found');
  END IF;

  IF v_avito_chat_id IS NOT NULL THEN
    INSERT INTO public.ignored_chats (avito_chat_id)
    VALUES (v_avito_chat_id)
    ON CONFLICT (avito_chat_id) DO NOTHING;
    v_ignored := true;
  END IF;

  DELETE FROM public.leads WHERE chat_id = p_chat_id;
  GET DIAGNOSTICS v_deleted_leads = ROW_COUNT;
  DELETE FROM public.chats WHERE id = p_chat_id;
  RETURN jsonb_build_object('deleted', true, 'ignored', v_ignored, 'deletedLeads', v_deleted_leads);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_cleanup_old_chats(p_days integer DEFAULT 90)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ids uuid[];
  v_deleted integer := 0;
BEGIN
  IF p_days IS NULL OR p_days < 1 THEN
    RAISE EXCEPTION 'p_days must be >= 1';
  END IF;

  SELECT coalesce(array_agg(id), '{}') INTO v_ids
  FROM public.chats
  WHERE avito_chat_id IS NOT NULL
    AND coalesce(last_message_at, updated_at, created_at) < now() - make_interval(days => p_days)
    AND status <> 'lead'
    AND needs_attention = false;

  IF cardinality(v_ids) = 0 THEN
    RETURN 0;
  END IF;

  -- Лиды удаляем отдельным запросом до чатов: у leads.chat_id стоит
  -- ON DELETE SET NULL, поэтому каскад чата не удалил бы их сам.
  DELETE FROM public.leads WHERE chat_id = ANY(v_ids);
  DELETE FROM public.chats WHERE id = ANY(v_ids);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_restore_chat(p_avito_chat_id text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted integer;
BEGIN
  DELETE FROM public.ignored_chats WHERE avito_chat_id = p_avito_chat_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted > 0;
END;
$$;

-- Supabase выдаёт EXECUTE на новые функции ролям anon/authenticated по
-- умолчанию. Для SECURITY DEFINER этого мало: REVOKE FROM PUBLIC их не
-- отзывает, и любой с публичным anon-ключом смог бы удалять чаты через
-- PostgREST. Поэтому явно отзываем у anon и authenticated.
REVOKE ALL ON FUNCTION public.rpc_delete_chat(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_cleanup_old_chats(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_restore_chat(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_block_ignored_chat() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_delete_chat(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_cleanup_old_chats(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_restore_chat(text) TO service_role;

-- Тот же разрыв был в 20261218180000_sync_leases.sql: блокировка синка тоже
-- должна быть доступна только service_role.
REVOKE ALL ON FUNCTION public.rpc_sync_lease_acquire(text, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_sync_lease_release(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_sync_lease_acquire(text, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_sync_lease_release(text, text, text) TO service_role;
