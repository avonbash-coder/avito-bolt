-- knowledge_items.source — происхождение пары «вопрос — ответ»:
--   'manual' — добавлена вручную в «Базе знаний» (вкладка «ИИ» → «Знания» или меню);
--   'chat'   — выучена из диалогов через карточку «✨ Обучить Z.ai этому ответу?»
--              после ручного ответа продавца покупателю.
-- Приложение работает и без этой колонки: ChatView при ошибке вставки с source
-- повторяет вставку без неё (старое поведение).
-- RLS/права не меняются: действует политика public_all_knowledge_items
-- из базовой миграции (FOR ALL TO anon, authenticated).
ALTER TABLE knowledge_items ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';
