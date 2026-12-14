/*
# Avi-Helper — каноническая схема базы (13 таблиц), соответствует живому
# Supabase-проекту «Avi-Helper».

1. Что здесь
   - 13 таблиц: products, product_variants, knowledge_items, chats, messages,
     leads, settings, orders, returns_tbl, reviews, waitlist, stock_movements,
     reply_templates.
   - RLS включён на всех таблицах; политики для single-tenant (без логина).
   - settings содержит ТОЛЬКО несекретные поля: ai_provider, ai_base_url,
     ai_model, system_prompt, reply_style, lead_notification_text.
     Секретные колонки (ai_api_key, avito_client_id, avito_client_secret,
     avito_user_id, avito2_*) удалены — ключи живут ТОЛЬКО в Supabase
     Edge Functions Secrets (APP_SHARED_SECRET, AI_API_KEY, AVITO_*).
   - Возврат называется returns_tbl (не «returns» — зарезервированное слово).

2. Как применять
   - Файл идемпотентный (IF NOT EXISTS / IF EXISTS) и безопасен для повторного
     запуска. Существующие данные не удаляются.
   - Если база уже создана (как в Avi-Helper) — файл просто приведёт колонки
     settings к новому виду (удалит секретные, если остались).

3. Edge-функции (7): ai-chat, ai-analytics, ai-tools, generate-listing,
   avito-api, avito-sync, settings-api. Настройки читаются/пишутся только
   через settings-api (verify_jwt = false, проверка X-App-Secret внутри).
*/

-- ============ 1. ТОВАРЫ И ВАРИАНТЫ ============

CREATE TABLE IF NOT EXISTS products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  base_price integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS product_variants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  size text NOT NULL DEFAULT '',
  color text NOT NULL DEFAULT '',
  quantity integer NOT NULL DEFAULT 0,
  price integer,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ============ 2. ЗНАНИЯ И ЧАТЫ ============

CREATE TABLE IF NOT EXISTS knowledge_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid REFERENCES products(id) ON DELETE CASCADE,
  question text NOT NULL,
  answer text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid REFERENCES products(id) ON DELETE SET NULL,
  buyer_name text NOT NULL DEFAULT 'Покупатель',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','lead','closed')),
  avito_chat_id text,
  needs_attention boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('buyer','assistant','seller')),
  text text NOT NULL,
  confidence numeric,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id uuid REFERENCES chats(id) ON DELETE SET NULL,
  product_id uuid REFERENCES products(id) ON DELETE SET NULL,
  buyer_name text NOT NULL DEFAULT 'Покупатель',
  contact text NOT NULL DEFAULT '',
  summary text NOT NULL DEFAULT '',
  variant_info text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','accepted','declined')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ============ 3. НАСТРОЙКИ (БЕЗ СЕКРЕТОВ) ============

CREATE TABLE IF NOT EXISTS settings (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  ai_provider text NOT NULL DEFAULT 'Z.ai (GLM)',
  ai_base_url text NOT NULL DEFAULT 'https://api.z.ai/api/paas/v4',
  ai_model text NOT NULL DEFAULT 'glm-4.7-flash',
  system_prompt text NOT NULL DEFAULT 'Ты — вежливый помощник продавца на Авито. Отвечай кратко и дружелюбно на вопросы покупателей о наличии, расцветках, размерах и посадке. Опирайся только на информацию из базы знаний и данных о товаре. Если покупатель готов купить — уточни расцветку, размер и количество, затем сообщи, что заявку передадут продавцу.',
  reply_style text NOT NULL DEFAULT '',
  lead_notification_text text NOT NULL DEFAULT 'Покупатель согласовал покупку. Проверьте чат и свяжитесь с ним.',
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- ЛЕГАЦИЯ: если в старой базе остались секретные колонки — удаляем их.
-- Ключи теперь только в Edge Functions Secrets.
ALTER TABLE settings DROP COLUMN IF EXISTS ai_api_key;
ALTER TABLE settings DROP COLUMN IF EXISTS avito_client_id;
ALTER TABLE settings DROP COLUMN IF EXISTS avito_client_secret;
ALTER TABLE settings DROP COLUMN IF EXISTS avito_user_id;
ALTER TABLE settings DROP COLUMN IF EXISTS avito2_client_id;
ALTER TABLE settings DROP COLUMN IF EXISTS avito2_client_secret;
ALTER TABLE settings DROP COLUMN IF EXISTS avito2_user_id;

-- ============ 4. ЗАКАЗЫ, ВОЗВРАТЫ, ОТЗЫВЫ ============

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id text NOT NULL DEFAULT '',
  buyer_name text NOT NULL DEFAULT 'Покупатель',
  item_title text NOT NULL DEFAULT '',
  amount integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','completed','cancelled')),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','avito')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS orders_external_id_key ON orders (external_id) WHERE external_id <> '';

-- ВАЖНО: таблица называется returns_tbl (слово «returns» зарезервировано)
CREATE TABLE IF NOT EXISTS returns_tbl (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_ref text NOT NULL DEFAULT '',
  buyer_name text NOT NULL DEFAULT '',
  reason text NOT NULL DEFAULT '',
  amount integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received','processed')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  buyer_name text NOT NULL DEFAULT '',
  order_ref text NOT NULL DEFAULT '',
  review_text text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ============ 5. ЛИСТ ОЖИДАНИЯ, СКЛАД, ШАБЛОНЫ ============

CREATE TABLE IF NOT EXISTS waitlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL DEFAULT '',
  contact text NOT NULL DEFAULT '',
  product_id uuid REFERENCES products(id) ON DELETE SET NULL,
  desired text NOT NULL DEFAULT '',
  note text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','notified','done')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid REFERENCES products(id) ON DELETE SET NULL,
  variant_name text NOT NULL DEFAULT '',
  qty integer NOT NULL DEFAULT 0,
  type text NOT NULL DEFAULT 'arrival' CHECK (type IN ('arrival','audit')),
  diff integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reply_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ============ 6. ИНДЕКСЫ ============

CREATE INDEX IF NOT EXISTS idx_variants_product ON product_variants(product_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_product ON knowledge_items(product_id);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id);
CREATE INDEX IF NOT EXISTS idx_chats_updated ON chats(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_returns_created ON returns_tbl(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reviews_created ON reviews(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_waitlist_created ON waitlist(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_created ON stock_movements(created_at DESC);

-- ============ 7. RLS И ПРАВА ============

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE chats ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE returns_tbl ENABLE ROW LEVEL SECURITY;
ALTER TABLE reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE waitlist ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE reply_templates ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'products','product_variants','knowledge_items','chats','messages','leads',
    'orders','returns_tbl','reviews','waitlist','stock_movements','reply_templates'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS public_all_%1$s ON %1$I', t);
    EXECUTE format(
      'CREATE POLICY public_all_%1$s ON %1$I FOR ALL TO anon, authenticated USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

DROP POLICY IF EXISTS public_settings_read ON settings;
CREATE POLICY public_settings_read ON settings FOR SELECT TO anon, authenticated USING (true);
-- Запись в settings через браузер закрыта: только Edge-функция settings-api
-- (service_role) имеет право UPDATE. Это защита от подмены модели/Base URL.

GRANT SELECT, INSERT, UPDATE, DELETE ON products, product_variants, knowledge_items,
  chats, messages, leads, orders, returns_tbl, reviews, waitlist, stock_movements, reply_templates
  TO anon, authenticated;
GRANT SELECT ON settings TO anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO service_role;
