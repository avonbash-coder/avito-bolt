import { createClient } from "@supabase/supabase-js";

export const supabase = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY);

// Имя системного чата вкладки «ИИ» (чат продавца с Z.ai). ChatView фильтрует его
// по этому имени, чтобы он не попадал в список диалогов с покупателями.
export const HUB_CHAT_NAME = "Z.ai ассистент";

// ВАЖНО: в типе Settings больше НЕТ секретных полей (ai_api_key,
// avito_client_secret и т.д.) — ключи хранятся в Supabase Secrets
// и в браузер не попадают. Таблица settings содержит только настройки.
export type Settings = { id: number; ai_provider: string; ai_base_url: string; ai_model: string; system_prompt: string; reply_style: string; lead_notification_text: string; created_at: string };
export type Product = { id: string; name: string; description: string; base_price: number; active: boolean; created_at: string };
export type ProductVariant = { id: string; product_id: string; size: string; color: string; quantity: number; price: number | null; created_at: string };
// source: 'manual' — добавлено вручную в «Базе знаний», 'chat' — выучено из
// диалогов через карточку «✨ Обучить Z.ai этому ответу?». Колонку добавляет
// миграция 20261215130000_knowledge_source.sql; до её применения поле undefined.
export type KnowledgeItem = { id: string; product_id: string | null; question: string; answer: string; source?: "manual" | "chat"; created_at: string };
// Поля item_* / last_message_* / unread_count / buyer_online добавляет
// миграция 20261216120000_chats_avito_ui.sql и заполняет avito-sync.
// До миграции они undefined — интерфейс использует fallback.
export type Chat = {
  id: string;
  product_id: string | null;
  buyer_name: string;
  status: "active" | "lead" | "closed";
  avito_chat_id: string | null;
  needs_attention: boolean;
  item_title?: string | null;
  price?: number | null;
  item_image_url?: string | null;
  buyer_avatar_url?: string | null;
  last_message_text?: string | null;
  last_message_at?: string | null;
  unread_count?: number | null;
  buyer_online?: boolean | null;
  last_message_read?: boolean | null;
  deleted_at?: string | null;
  deleted_reason?: string | null;
  ai_handled_at?: string | null;
  seller_active_at?: string | null;
  created_at: string;
  updated_at: string;
};
// status/avito_message_id — этап 1 (миграция 20261216100000): 'draft' — черновик,
// 'pending' — в момент отправки, 'sent' — ушло в Авито (avito_message_id
// присвоен Авито и уникален внутри чата), 'failed' — сбой отправки.
// До применения миграции поля undefined — интерфейс их просто не показывает.
export type Message = { id: string; chat_id: string; role: "buyer" | "assistant" | "seller"; text: string; confidence: number | null; created_at: string; status?: "draft" | "pending" | "sent" | "failed"; avito_message_id?: string | null; send_error?: string | null; is_test?: boolean };
export type Lead = { id: string; chat_id: string | null; product_id: string | null; buyer_name: string; contact: string; summary: string; variant_info: string; status: "new" | "accepted" | "declined"; created_at: string };
export type ReplyTemplate = { id: string; title: string; body: string; created_at: string };
// stock_deducted: true — по заказу уже списана 1 шт. со склада (триггер
// orders_auto_deduct_stock из миграции 20261215140000). Ставится автоматически
// при переводе заказа в completed; до применения миграции поле undefined.
export type Order = { id: string; external_id: string; buyer_name: string; item_title: string; amount: number; status: "new" | "completed" | "cancelled"; source: "manual" | "avito"; stock_deducted?: boolean; variant_id?: string | null; created_at: string };
// variant_id — этап 1 (6.4): возврат привязан к конкретному варианту (размер/цвет),
// «Вернуть на склад» увеличивает остаток именно этого варианта. До миграции — undefined.
export type ReturnRow = { id: string; order_ref: string; buyer_name: string; reason: string; amount: number; status: "received" | "processed"; variant_id?: string | null; created_at: string };
export type ReviewRow = { id: string; buyer_name: string; order_ref: string; review_text: string; status: "draft" | "sent"; created_at: string };
export type WaitlistKind = "waitlist" | "deferred" | "follow_up";
export type WaitlistRow = { id: string; name: string; contact: string; product_id: string | null; chat_id?: string | null; kind?: WaitlistKind | null; desired: string; note: string; status: "waiting" | "notified" | "done"; created_at: string };
// type: 'arrival' — приход, 'audit' — ревизия, 'sale' — продажа по завершённому
// заказу (авто-списание, diff = -1), 'writeoff' — списание брака/порчи
// (зарезервировано, вставок пока нет).
// variant_id — этап 1 (6.4): движение привязано к варианту товара (размер/цвет).
export type StockMovement = { id: string; product_id: string | null; variant_id?: string | null; variant_name: string; qty: number; type: "arrival" | "audit" | "sale" | "writeoff"; diff: number; created_at: string };

// ИИ-ключи (таблица ai_keys, до 10 записей). api_key с сервера НЕ приходит
// никогда — вместо него маска «••••1234» в поле key_mask. Чтение/запись только
// через Edge-функцию ai-keys-api (service_role): у таблицы RLS без политик.
export type AiKeyStatus = "ok" | "error" | "rate_limit" | "no_balance";

// История импортов «Аналитики спроса» (опциональная таблица demand_history,
// миграция 20261215120100). Пока SQL не применён — DemandView работает на
// localStorage, это только резерв.
export type DemandHistoryRow = { id: string; raw_text: string; entries: Array<{ query: string; count: number }>; queries_count: number; total_count: number; created_at: string };
export type AiKeyRecord = {
  id: string;
  title: string;
  provider: string;
  base_url: string;
  model: string;
  is_active: boolean;
  priority: number;
  last_status: AiKeyStatus | null;
  last_error: string | null;
  last_checked_at: string | null;
  created_at: string;
  key_mask: string;
};
