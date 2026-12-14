import { createClient } from "@supabase/supabase-js";

export const supabase = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY);

export type Product = { id: string; name: string; description: string; base_price: number; active: boolean; created_at: string };
export type ProductVariant = { id: string; product_id: string; size: string; color: string; quantity: number; price: number | null; created_at: string };
export type KnowledgeItem = { id: string; product_id: string | null; question: string; answer: string; created_at: string };
export type Chat = { id: string; product_id: string | null; buyer_name: string; status: "active" | "lead" | "closed"; avito_chat_id: string | null; needs_attention: boolean; created_at: string; updated_at: string };
export type Message = { id: string; chat_id: string; role: "buyer" | "assistant" | "seller"; text: string; confidence: number | null; created_at: string };
export type Lead = { id: string; chat_id: string | null; product_id: string | null; buyer_name: string; contact: string; summary: string; variant_info: string; status: "new" | "accepted" | "declined"; created_at: string };
export type Settings = { id: number; ai_provider: string; ai_base_url: string; ai_model: string; ai_api_key: string; avito_client_id: string; avito_client_secret: string; avito_user_id: string; avito2_client_id: string; avito2_client_secret: string; avito2_user_id: string; system_prompt: string; reply_style: string; lead_notification_text: string };
export type ReplyTemplate = { id: string; title: string; body: string; created_at: string };
export type Order = { id: string; external_id: string; buyer_name: string; item_title: string; amount: number; status: "new" | "completed" | "cancelled"; source: "manual" | "avito"; created_at: string };
export type ReturnRow = { id: string; order_ref: string; buyer_name: string; reason: string; amount: number; status: "received" | "processed"; created_at: string };
export type ReviewRow = { id: string; buyer_name: string; order_ref: string; review_text: string; status: "draft" | "sent"; created_at: string };
export type WaitlistRow = { id: string; name: string; contact: string; product_id: string | null; desired: string; note: string; status: "waiting" | "notified" | "done"; created_at: string };
export type StockMovement = { id: string; product_id: string | null; variant_name: string; qty: number; type: "arrival" | "audit"; diff: number; created_at: string };
