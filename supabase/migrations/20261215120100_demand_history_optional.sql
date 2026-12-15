/*
# НЕ ПРИМЕНЯТЬ БЕЗ ПОДТВЕРЖДЕНИЯ!
#
# Опциональная таблица demand_history для раздела «Аналитика спроса».
# Приложение работает и без неё: история импортов хранится в localStorage
# браузера. Но если выполнить этот скрипт, история будет сохраняться и в базе
# (доступна с любого устройства, бэкап в Supabase).
#
# Как работает приложение:
#   - при открытии «Аналитики спроса» читает demand_history (последние 20
#     записей); локальные записи без привязки к базе добавляются к списку;
#   - при сохранении импорта код сначала пробует вставить строку в
#     demand_history; если таблицы нет (PGRST205) — переходит на localStorage
#     и больше не пытается писать в базу до перезагрузки страницы;
#   - если таблица есть — сохраняет в базу + помечает запись как «в базе».
#
# Идемпотентность: повторный запуск безопасен (IF NOT EXISTS / IF EXISTS,
# DROP+CREATE POLICY, повторяемые GRANT). Существующие данные не удаляются.
# RLS включён; политика public_all (anon/authenticated) — та же модель
# single-tenant без логина, что и у остальных таблиц (кроме settings/ai_keys).
# Изменение не требуется: таблица содержит только вставленные продавцом
# тексты спроса, без секретов.

CREATE TABLE IF NOT EXISTS demand_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  raw_text text NOT NULL DEFAULT '',              -- исходные вставленные данные (до 4000 симв.)
  entries jsonb NOT NULL DEFAULT '[]',            -- распознанный массив [{query, count}]
  queries_count integer NOT NULL DEFAULT 0,       -- сколько запросов распознано
  total_count integer NOT NULL DEFAULT 0,         -- суммарная частотность
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_demand_history_created ON demand_history(created_at DESC);

ALTER TABLE demand_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS public_all_demand_history ON demand_history;
CREATE POLICY public_all_demand_history ON demand_history
  FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON demand_history TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON demand_history TO service_role;
*/
