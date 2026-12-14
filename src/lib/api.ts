import type { Chat, Message, Settings } from "./db";
import { supabase } from "./db";

const FN_BASE = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1`;

// Общий секрет приложения (та же строка, что в Secrets под именем
// APP_SHARED_SECRET). Он проверяется каждой Edge-функцией.
const APP_SECRET: string = import.meta.env.VITE_APP_SHARED_SECRET ?? "";

async function callFn<T>(name: string, body: unknown): Promise<T> {
  const response = await fetch(`${FN_BASE}/${name}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}`,
      "Content-Type": "application/json",
      ...(APP_SECRET ? { "X-App-Secret": APP_SECRET } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `Ошибка запроса (${response.status})`);
  return data as T;
}

export function sendChatMessage(chatId: string, message: string) { return callFn<{ reply: string; messageId: string; leadCreated: boolean }>("ai-chat", { chatId, message }); }
export function askAnalytics(question: string) { return callFn<{ answer: string }>("ai-analytics", { question, mode: "analytics" }); }
export function generateListing(productId: string, variantIds?: string[]) { return callFn<{ title: string; body: string }>("generate-listing", { productId, variantIds }); }
export function syncAvito(chatId?: string) { return callFn<{ importedChats: number; importedMessages: number }>("avito-sync", { chatId }); }
export function runAiTool(task: string, params: Record<string, unknown>) { return callFn<{ result: string }>("ai-tools", { task, params }); }
export function avitoApi<T = unknown>(action: string, payload: Record<string, unknown> = {}) { return callFn<{ data?: T; orders?: T }>("avito-api", { action, ...payload }); }

// Настройки теперь читаются и сохраняются ТОЛЬКО через защищённую
// функцию settings-api. Прямого доступа браузера к таблице settings нет
// (RLS закрыт), секретных полей в настройках не существует — ключи живут
// в Supabase Secrets.
export async function getSettings(): Promise<Settings | null> {
  const { settings } = await callFn<{ settings: Settings | null }>("settings-api", { action: "get" });
  return settings ?? null;
}

export async function saveSettings(patch: Partial<Settings>): Promise<void> {
  await callFn<{ settings: Settings }>("settings-api", { action: "update", patch });
}

export async function loadMessages(chatId: string): Promise<Message[]> { const { data, error } = await supabase.from("messages").select("*").eq("chat_id", chatId).order("created_at", { ascending: true }).limit(200); if (error) throw error; return data ?? []; }
export async function loadChats(): Promise<Chat[]> { const { data, error } = await supabase.from("chats").select("*").order("updated_at", { ascending: false }).limit(100); if (error) throw error; return data ?? []; }
