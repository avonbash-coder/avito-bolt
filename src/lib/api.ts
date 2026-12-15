import type { AiKeyRecord, AiKeyStatus, Chat, Message, Settings } from "./db";
import { supabase } from "./db";

const FN_BASE = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1`;

// Общий секрет приложения (та же строка, что в Secrets под именем
// APP_SHARED_SECRET). Он проверяется каждой Edge-функцией.
const APP_SECRET: string = import.meta.env.VITE_APP_SHARED_SECRET ?? "";

/** Ошибка с деталями от провайдера ИИ (HTTP-статус, код Z.ai и т.д.). Ключ не передаётся. */
export class ApiError extends Error {
  httpStatus?: number;      // HTTP-статус ответа провайдера (например 429)
  providerCode?: string;    // внутренний код Z.ai (например "1302")
  providerMessage?: string; // исходное сообщение Z.ai
  hint?: string;            // человеческая подсказка, что делать
  model?: string;           // модель, к которой был запрос
  endpoint?: string;        // URL запроса (без ключа)
  retried?: boolean;        // был ли автоповтор на сервере

  constructor(message: string, data?: Record<string, unknown> | null) {
    super(message);
    this.name = "ApiError";
    if (data && typeof data === "object") {
      if (typeof data.httpStatus === "number") this.httpStatus = data.httpStatus;
      if (typeof data.providerCode === "string") this.providerCode = data.providerCode;
      if (typeof data.providerMessage === "string") this.providerMessage = data.providerMessage;
      if (typeof data.hint === "string") this.hint = data.hint;
      if (typeof data.model === "string") this.model = data.model;
      if (typeof data.endpoint === "string") this.endpoint = data.endpoint;
      if (typeof data.retried === "boolean") this.retried = data.retried;
    }
  }
}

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
  if (!response.ok) throw new ApiError(data?.error || `Ошибка запроса (${response.status})`, data);
  return data as T;
}

export function sendChatMessage(chatId: string, message: string) { return callFn<{ reply: string; messageId: string; leadCreated: boolean; confidence: number | null; escalated: boolean }>("ai-chat", { chatId, message }); }
/** Обучение ИИ из чата: пара «вопрос покупателя — ручной ответ продавца» пишется
 *  в knowledge_items ТОЛЬКО через Edge-функцию ai-tools (X-App-Secret);
 *  product_id берётся из чата на сервере, не из браузера. */
export function saveKnowledge(chatId: string, question: string, answer: string) { return callFn<{ saved: boolean; id: string | null; product_id: string | null }>("ai-tools", { task: "saveKnowledge", chatId, question, answer }); }
/** Вопрос продавца во вкладке «ИИ» (чат с Z.ai): тот же ai-chat в режиме hub — без лидов и эскалаций. */
export function sendHubMessage(chatId: string, message: string) { return callFn<{ reply: string; messageId: string }>("ai-chat", { chatId, message, hub: true }); }
export function askAnalytics(question: string) { return callFn<{ answer: string }>("ai-analytics", { question, mode: "analytics" }); }
export function generateListing(productId: string, variantIds?: string[]) { return callFn<{ title: string; body: string }>("generate-listing", { productId, variantIds }); }
export function syncAvito(chatId?: string) { return callFn<{ importedChats: number; importedMessages: number }>("avito-sync", { chatId }); }
export function runAiTool(task: string, params: Record<string, unknown>) { return callFn<{ result: string; model?: string; endpoint?: string }>("ai-tools", { task, params }); }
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

// ============ ИИ-ключи (таблица ai_keys, до 10 записей) ============
// Всё идёт через Edge-функцию ai-keys-api: у таблицы RLS без политик,
// поэтому браузер не может обращаться к ней напрямую. api_key с сервера
// не возвращается никогда — только маска ••••1234 (поле key_mask).

export function aiKeysList() {
  return callFn<{ keys: AiKeyRecord[]; count: number; limit: number }>("ai-keys-api", { action: "list" });
}

export function aiKeysCreate(input: { title: string; provider: string; base_url: string; model: string; api_key: string; priority?: number; is_active?: boolean }) {
  return callFn<{ key: AiKeyRecord }>("ai-keys-api", { action: "create", ...input });
}

export function aiKeysUpdate(id: string, patch: { title?: string; provider?: string; base_url?: string; model?: string; priority?: number; api_key?: string }) {
  return callFn<{ key: AiKeyRecord }>("ai-keys-api", { action: "update", id, patch });
}

export function aiKeysActivate(id: string) {
  return callFn<{ key: AiKeyRecord }>("ai-keys-api", { action: "activate", id });
}

export function aiKeysDelete(id: string) {
  return callFn<{ ok: boolean }>("ai-keys-api", { action: "delete", id });
}

/** Проверочный ping конкретного ключа. Возвращает статус и код ошибки провайдера (без ключа).
 *  requestedModel — модель, записанная у ключа; model — фактическая ответившая
 *  (может отличаться, если приложение автоматически переключилось на запасную). */
export function aiKeysCheck(id: string) {
  return callFn<{
    ok: boolean;
    status: AiKeyStatus;
    error?: string;
    httpStatus?: number;
    providerCode?: string;
    providerMessage?: string;
    hint?: string;
    model?: string;
    requestedModel?: string;
    endpoint?: string;
  }>("ai-keys-api", { action: "check", id });
}

export async function loadMessages(chatId: string): Promise<Message[]> { const { data, error } = await supabase.from("messages").select("*").eq("chat_id", chatId).order("created_at", { ascending: true }).limit(200); if (error) throw error; return data ?? []; }
export async function loadChats(): Promise<Chat[]> { const { data, error } = await supabase.from("chats").select("*").order("updated_at", { ascending: false }).limit(100); if (error) throw error; return data ?? []; }
