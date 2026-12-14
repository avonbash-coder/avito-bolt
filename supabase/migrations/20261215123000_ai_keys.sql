-- ============================================================
-- ai_keys — безопасное хранение до 10 ключей/провайдеров ИИ.
--
-- Зачем: приложение может держать несколько вариантов ИИ-ключей
-- («Z.ai Free 1», «DeepSeek основной», «OpenRouter запасной»…)
-- и автоматически переключаться между ними, когда у активного
-- ключа закончился баланс/пакет (код 1113) или сработал лимит
-- (1302/1305) либо провайдер вернул 5xx.
--
-- Безопасность (обязательно):
--   * RLS включён; политик для anon/authenticated НЕТ;
--   * все права у anon и authenticated ОТЗЫВАЮТСЯ — браузер не
--     может ни читать, ни писать эту таблицу даже при ослабленном
--     RLS в будущем;
--   * доступ ТОЛЬКО у service_role (Supabase Edge-функции);
--   * колонка api_key никогда не уходит во фронтенд: Edge-функция
--     ai-keys-api возвращает только маску «••••1234» и метаданные;
--   * не больше одного активного ключа (частичный уникальный индекс);
--   * не больше 10 строк (триггер-предохранитель + проверка в
--     Edge-функции ai-keys-api с понятным сообщением).
--
-- Файл идемпотентный: безопасно запускать повторно.
-- ============================================================

-- ============ 1. ТАБЛИЦА ============

CREATE TABLE IF NOT EXISTS public.ai_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,                                  -- «Z.ai Free 1», «DeepSeek основной»
  provider text NOT NULL DEFAULT 'zai',                 -- zai / openai-compatible / deepseek / openrouter / ...
  base_url text NOT NULL DEFAULT 'https://api.z.ai/api/paas/v4',
  model text NOT NULL DEFAULT 'glm-4.7-flash',
  api_key text NOT NULL,                                -- ХРАНИТСЯ ТОЛЬКО НА СЕРВЕРЕ, наружу не отдаётся
  is_active boolean NOT NULL DEFAULT false,
  priority integer NOT NULL DEFAULT 100,                -- меньше = выше в очереди автопереключения
  last_status text,                                     -- ok / error / rate_limit / no_balance
  last_error text,                                      -- текст последней ошибки БЕЗ самого ключа
  last_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_keys_last_status_check
    CHECK (last_status IS NULL OR last_status IN ('ok','error','rate_limit','no_balance')),
  CONSTRAINT ai_keys_priority_range CHECK (priority BETWEEN 1 AND 999),
  CONSTRAINT ai_keys_base_url_format CHECK (base_url LIKE 'http%' OR base_url LIKE 'https%')
);

-- Не больше ОДНОГО активного ключа одновременно.
CREATE UNIQUE INDEX IF NOT EXISTS ai_keys_single_active
  ON public.ai_keys (is_active) WHERE is_active;

-- Порядок обхода ключей при автопереключении.
CREATE INDEX IF NOT EXISTS ai_keys_active_order
  ON public.ai_keys (priority ASC, created_at ASC)
  WHERE is_active;

-- ============ 2. ПРЕДОХРАНИТЕЛЬ: МАКСИМУМ 10 КЛЮЧЕЙ ============

CREATE OR REPLACE FUNCTION public.ai_keys_guard_max10()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (SELECT count(*) FROM public.ai_keys) >= 10 THEN
    RAISE EXCEPTION 'ai_keys: можно сохранить не более 10 ключей. Удалите или отредактируйте существующие.';
  END IF;
  RETURN new;
END;
$$;

DROP TRIGGER IF EXISTS ai_keys_max10_guard ON public.ai_keys;
CREATE TRIGGER ai_keys_max10_guard
  BEFORE INSERT ON public.ai_keys
  FOR EACH ROW EXECUTE FUNCTION public.ai_keys_guard_max10();

-- ============ 3. RLS И ПРАВА (СТРОГО) ============

ALTER TABLE public.ai_keys ENABLE ROW LEVEL SECURITY;

-- Политик для anon/authenticated НЕТ (см. выше) — но отзываем и права,
-- чтобы даже будущие ослабления RLS не открыли таблицу браузеру.
REVOKE ALL ON public.ai_keys FROM anon;
REVOKE ALL ON public.ai_keys FROM authenticated;
REVOKE ALL ON public.ai_keys FROM PUBLIC;

-- Доступ только у service_role (Edge-функции работают под ним).
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_keys TO service_role;

COMMENT ON TABLE public.ai_keys IS
  'До 10 ключей/провайдеров ИИ с автопереключением. api_key только на сервере; во фронтенд отдаётся маска ••••1234 через Edge-функцию ai-keys-api (service_role). anon/authenticated доступа нет.';
