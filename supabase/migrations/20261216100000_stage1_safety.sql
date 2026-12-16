/*
# Этап 1 (пункты 6.1–6.4): безопасность реальной отправки в Авито.

Что делает (все изменения идемпотентны, существующие данные не трогаются):

  1. messages.avito_message_id + messages.status (6.1, 6.4)
     - avito_message_id — идентификатор сообщения, которое вернуло API Авито
       при отправке. Уникальный частичный индекс (WHERE avito_message_id IS
       NOT NULL) = дедупликация: повторная вставка того же сообщения
       нарушает уникальность и обрабатывается как «уже отправлено»
       (эквивалент ON CONFLICT DO NOTHING на уровне вставляющего кода).
     - status: 'draft' (черновик, ещё не в Авито), 'pending' (отправляется),
       'sent' (успешно отправлено), 'failed' (сбой отправки). Существующие
       строки получают 'draft' — статус важен только для исходящих.
     - send_error — текст последней ошибки отправки (заполняется при
       status 'failed', пишется Edge-функциями avito-api / ai-chat).
  2. rate_events + RPC (6.3)
     - rate_events — журнал событий лимитов (бакет + время; для бакета
       ai_tokens ещё и оценка израсходованных токенов). RLS включён без
       политик: писать/читать может только service_role (Edge-функции).
     - rpc_rate_limit_acquire(p_bucket, p_max, p_window_sec, p_min_gap_ms):
       атомарно (advisory-блокировка на бакет) проверяет окно и минимальный
       интервал, при успехе записывает событие. Используется для отправки
       сообщений (4–6/мин, интервал 8–25 с) и setPrice (отдельный бакет).
     - rpc_ai_token_quota(p_tokens, p_daily_max, p_record): дневная квота
       токенов ИИ (скользящие 24 часа, оценка: символы/4).
  3. settings.autopilot_enabled (6.3)
     - Тумблер «автопилота» ИИ: отправлять ли ответы ИИ покупателям в Авито
       автоматически. Читается/пишется функцией ai-chat (service_role),
       т.к. settings-api менять нельзя. Значение по умолчанию — false
       (автопилот выключен: ответы ИИ остаются черновиками, пока продавец
       не включит тумблер).
  4. variant_id у orders / returns_tbl / stock_movements (6.4)
     - Прямая ссылка на вариант (product_variants.id) вместо поиска по
       названию: заказы, возвраты и движения склада можно привязать к
       конкретному размеру/цвету. FK с ON DELETE SET NULL.

Как применять: Supabase Dashboard → SQL Editor → вставить весь файл → Run.
Повторный запуск безопасен (IF NOT EXISTS / CREATE OR REPLACE / guarded).
*/

-- ============ 1. messages: ай-ди Авито и статус доставки ============

ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS avito_message_id text;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'draft';
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS send_error text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'messages_status_check'
      AND conrelid = 'public.messages'::regclass
  ) THEN
    ALTER TABLE public.messages
      ADD CONSTRAINT messages_status_check
      CHECK (status IN ('draft','pending','sent','failed'));
  END IF;
END
$$;

-- Дедупликация: одно сообщение Авито — одна строка в messages.
-- Вставляющий код (avito-api sendMessage, ai-chat insertAssistantRow) делает
-- обычную INSERT и обрабатывает код 23505 как «уже отправлено», поэтому
-- индекс остаётся ЧАСТИЧНЫМ на (avito_message_id): он ловит дубликат при
-- обычной INSERT и ускоряет поиск существующей строки .eq("avito_message_id",
-- ...) — этот поиск в коде идёт без chat_id. Составной (chat_id,
-- avito_message_id) использовать нельзя: тогда один avito_message_id мог бы
-- лежать в двух чатах, и .maybeSingle() вернул бы ошибку.
CREATE UNIQUE INDEX IF NOT EXISTS messages_avito_message_id_key
  ON public.messages (avito_message_id)
  WHERE avito_message_id IS NOT NULL;

-- ============ 2. rate_events: журнал лимитов ============

CREATE TABLE IF NOT EXISTS public.rate_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bucket text NOT NULL,
  tokens integer,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rate_events_bucket_time
  ON public.rate_events (bucket, created_at DESC);

ALTER TABLE public.rate_events ENABLE ROW LEVEL SECURITY;

-- Только Edge-функции (service_role); anon/authenticated ничего не могут.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.rate_events TO service_role;

-- ============ 2а. RPC: окно + минимальный интервал (пункт 6.3) ============

CREATE OR REPLACE FUNCTION public.rpc_rate_limit_acquire(
  p_bucket text,
  p_max integer,
  p_window_sec integer,
  p_min_gap_ms bigint DEFAULT 0
) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_now timestamptz := now();
  v_count integer;
  v_last timestamptz;
  v_gap_ms bigint;
BEGIN
  -- Атомарность на бакет: параллельные вызовы выстраиваются в очередь.
  PERFORM pg_advisory_xact_lock(hashtext('rl:' || p_bucket));

  SELECT count(*), max(created_at) INTO v_count, v_last
    FROM public.rate_events
   WHERE bucket = p_bucket
     AND created_at > v_now - make_interval(secs => p_window_sec);

  IF v_count >= p_max THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', 'rate_limit',
      'wait_ms', 0,
      'retry_after_s', p_window_sec,
      'count', v_count
    );
  END IF;

  IF v_last IS NOT NULL AND p_min_gap_ms > 0 THEN
    v_gap_ms := p_min_gap_ms - (extract(epoch FROM (v_now - v_last)) * 1000)::bigint;
    IF v_gap_ms > 0 THEN
      RETURN jsonb_build_object(
        'allowed', false,
        'reason', 'too_soon',
        'wait_ms', v_gap_ms,
        'retry_after_s', (v_gap_ms / 1000)::integer + 1
      );
    END IF;
  END IF;

  INSERT INTO public.rate_events (bucket) VALUES (p_bucket);

  -- Дешёвая чистка: журнал нужен только за последние сутки.
  DELETE FROM public.rate_events
   WHERE created_at < v_now - interval '26 hours';

  RETURN jsonb_build_object('allowed', true, 'wait_ms', 0, 'count', v_count + 1);
END;
$$;

-- ============ 2б. RPC: дневная квота токенов ИИ (пункт 6.3) ============

CREATE OR REPLACE FUNCTION public.rpc_ai_token_quota(
  p_tokens integer,
  p_daily_max integer,
  p_record boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_used integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('rl:ai_tokens'));

  SELECT coalesce(sum(tokens), 0) INTO v_used
    FROM public.rate_events
   WHERE bucket = 'ai_tokens'
     AND created_at > now() - interval '24 hours';

  IF p_record THEN
    INSERT INTO public.rate_events (bucket, tokens) VALUES ('ai_tokens', p_tokens);
    v_used := v_used + p_tokens;
  END IF;

  RETURN jsonb_build_object(
    'allowed', (v_used + CASE WHEN p_record THEN 0 ELSE p_tokens END) <= p_daily_max,
    'used', v_used,
    'remaining', greatest(p_daily_max - v_used, 0)
  );
END;
$$;

-- RPC исполняются только Edge-функциями (service_role).
REVOKE EXECUTE ON FUNCTION public.rpc_rate_limit_acquire(text, integer, integer, bigint) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.rpc_ai_token_quota(integer, integer, boolean) FROM anon, authenticated;

-- ============ 3. settings: тумблер автопилота ИИ (пункт 6.3) ============

ALTER TABLE public.settings ADD COLUMN IF NOT EXISTS autopilot_enabled boolean NOT NULL DEFAULT false;

-- ============ 4. variant_id: заказы, возвраты, движения склада (6.4) ============

ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS variant_id uuid
  REFERENCES public.product_variants(id) ON DELETE SET NULL;

ALTER TABLE public.returns_tbl ADD COLUMN IF NOT EXISTS variant_id uuid
  REFERENCES public.product_variants(id) ON DELETE SET NULL;

ALTER TABLE public.stock_movements ADD COLUMN IF NOT EXISTS variant_id uuid
  REFERENCES public.product_variants(id) ON DELETE SET NULL;
