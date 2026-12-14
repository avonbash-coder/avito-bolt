/*
# Avito Assistant — initial schema

1. Plain-English explanation
   Single-tenant app (no sign-in) for an Avito seller: manages products with
   size/color variants, a trainable knowledge base (Q&A), buyer chats handled
   by an AI assistant, approved leads, and AI settings.

2. New Tables
   - products: id, name, description, base_price, active, created_at
   - product_variants: id, product_id (FK), size, color, quantity, price, created_at
   - knowledge_items: id, product_id (nullable FK — global items allowed),
     question, answer, created_at
   - chats: id, product_id (nullable FK), buyer_name, status
     ('active' | 'lead' | 'closed'), avito_chat_id, created_at, updated_at
   - messages: id, chat_id (FK), role ('buyer'|'assistant'|'seller'), text, created_at
   - leads: id, chat_id (FK), product_id (nullable FK), buyer_name, contact,
     summary, variant_info, status ('new'|'accepted'|'declined'), created_at
   - settings: singleton row (id=1), ai_provider, ai_base_url, ai_model,
     ai_api_key, avito_client_id, avito_client_secret, avito_user_id,
     system_prompt, lead_notification_text

3. Security
   - RLS enabled on all tables.
   - Policies TO anon, authenticated USING (true) — the app is intentionally
     public/shared single-tenant (no sign-in).
   - Grants: anon + authenticated CRUD; service_role full CRUD for edge functions.
*/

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
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('buyer','assistant','seller')),
  text text NOT NULL,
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

CREATE TABLE IF NOT EXISTS settings (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  ai_provider text NOT NULL DEFAULT 'zai',
  ai_base_url text NOT NULL DEFAULT 'https://api.z.ai/api/paas/v4',
  ai_model text NOT NULL DEFAULT 'glm-4.6',
  ai_api_key text NOT NULL DEFAULT '',
  avito_client_id text NOT NULL DEFAULT '',
  avito_client_secret text NOT NULL DEFAULT '',
  avito_user_id text NOT NULL DEFAULT '',
  system_prompt text NOT NULL DEFAULT 'Ты — вежливый помощник продавца детских трусиков на Авито. Отвечай кратко и дружелюбно на вопросы покупателей о наличии, расцветках, размерах и посадке. Опирайся только на информацию из базы знаний и данных о товаре. Если покупатель готов купить — уточни расцветку, размер и количество, затем сообщи, что заявку передадут продавцу.',
  lead_notification_text text NOT NULL DEFAULT 'Покупатель согласовал покупку. Проверьте чат и свяжитесь с ним.',
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_variants_product ON product_variants(product_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_product ON knowledge_items(product_id);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id);
CREATE INDEX IF NOT EXISTS idx_chats_updated ON chats(updated_at DESC);

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE chats ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON products TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON product_variants TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON knowledge_items TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON chats TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON messages TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON leads TO anon, authenticated;
GRANT SELECT, UPDATE ON settings TO anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON products TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON product_variants TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON knowledge_items TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON chats TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON messages TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON leads TO service_role;
GRANT SELECT, UPDATE ON settings TO service_role;

DROP POLICY IF EXISTS "public_products" ON products;
CREATE POLICY "public_products" ON products FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "public_variants" ON product_variants;
CREATE POLICY "public_variants" ON product_variants FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "public_knowledge" ON knowledge_items;
CREATE POLICY "public_knowledge" ON knowledge_items FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "public_chats" ON chats;
CREATE POLICY "public_chats" ON chats FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "public_messages" ON messages;
CREATE POLICY "public_messages" ON messages FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "public_leads" ON leads;
CREATE POLICY "public_leads" ON leads FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "public_settings" ON settings;
CREATE POLICY "public_settings" ON settings FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "public_settings_update" ON settings;
CREATE POLICY "public_settings_update" ON settings FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);
