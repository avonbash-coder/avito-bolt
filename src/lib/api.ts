import type { AiKeyRecord, AiKeyStatus, Chat, Message, Settings, WaitlistKind } from "./db";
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

export function sendChatMessage(chatId: string, message: string, test = false) { return callFn<ChatReplyResult>("ai-chat", { chatId, message, ...(test ? { test: true } : {}) }); }
/** Обучение ИИ из чата: пара «вопрос покупателя — ручной ответ продавца» пишется
 *  в knowledge_items ТОЛЬКО через Edge-функцию ai-tools (X-App-Secret);
 *  product_id берётся из чата на сервере, не из браузера. */
export function saveKnowledge(chatId: string, question: string, answer: string) { return callFn<{ saved: boolean; id: string | null; product_id: string | null }>("ai-tools", { task: "saveKnowledge", chatId, question, answer }); }
/** Вопрос продавца во вкладке «ИИ» (чат с Z.ai): тот же ai-chat в режиме hub — без лидов и эскалаций. */
export function sendHubMessage(chatId: string, message: string) { return callFn<{ reply: string; messageId: string }>("ai-chat", { chatId, message, hub: true }); }

/** Результат ai-chat для сообщения покупателя: что стало с ответом ИИ. */
export type ChatReplyResult = {
  reply: string;
  replyOriginal?: string;
  messageId: string | null;
  leadCreated: boolean;
  confidence: number | null;
  escalated: boolean;
  /** sent — ушло покупателю в Авито; local — тестовый чат; draft — автопилот
   *  выключен; blocked — стоп-слово/контакты/ссылки (6.2); quiet_hours /
   *  rate_limited — лимиты этапа 1; failed — сбой Авито; skipped — режим «ИИ». */
  sendStatus?: "sent" | "local" | "draft" | "blocked" | "quiet_hours" | "rate_limited" | "failed" | "skipped";
  /** При sendStatus "quiet_hours" или "rate_limited": секунд до следующей попытки. */
  retry_after_s?: number;
  sent?: boolean;
  avitoMessageId?: string | null;
  sendError?: string;
};

export function askAnalytics(question: string) { return callFn<{ answer: string }>("ai-analytics", { question, mode: "analytics" }); }
export function generateListing(productId: string, variantIds?: string[]) { return callFn<{ title: string; body: string }>("generate-listing", { productId, variantIds }); }
/** Результат avito-sync. ai* — best-effort ответы автопилота на последние входящие без ответа. */
export type AvitoSyncResult = {
  importedChats: number;
  importedMessages: number;
  skippedMessagesNoId?: number;
  skippedServiceChats?: number;
  skippedBuyerChats?: number;
  skippedIgnoredChats?: number;
  skippedOldChats?: number;
  aiReplies?: number;
  aiErrors?: number;
};

let syncInFlight: Promise<AvitoSyncResult> | null = null;

/** Событие после успешного автосинка: экраны перечитывают данные без Realtime. */
export const AVITO_SYNC_EVENT = "avito-sync-complete";

function notifySync(result: AvitoSyncResult) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<AvitoSyncResult>(AVITO_SYNC_EVENT, { detail: result }));
  }
}

/** Один общий синк на всё приложение: параллельные вызовы ждут тот же запрос. */
export async function syncAvito(chatId?: string): Promise<AvitoSyncResult> {
  if (chatId) {
    const result = await callFn<AvitoSyncResult>("avito-sync", { chatId, skipAi: true });
    notifySync(result);
    return result;
  }
  if (syncInFlight) return syncInFlight;
  const request = callFn<AvitoSyncResult>("avito-sync", {}).then((result) => {
    notifySync(result);
    return result;
  });
  syncInFlight = request;
  try {
    return await request;
  } finally {
    if (syncInFlight === request) syncInFlight = null;
  }
}
export function runAiTool(task: string, params: Record<string, unknown>) { return callFn<{ result: string; model?: string; endpoint?: string }>("ai-tools", { task, params }); }
export function avitoApi<T = unknown>(action: string, payload: Record<string, unknown> = {}) { return callFn<{ data?: T; orders?: T }>("avito-api", { action, ...payload }); }

/** Перемещение чата в корзину. Сообщения, объявление и лиды сохраняются. */
export function deleteChat(chatId: string) {
  return callFn<{ data?: { deleted?: boolean; trashed?: boolean; ignored?: boolean; reason?: string } }>(
    "avito-api",
    { action: "deleteChat", chatId },
  );
}

/** Корзина: чаты с deleted_at, включая объявление и последнее сообщение. */
export async function loadTrash(): Promise<Chat[]> {
  const { data, error } = await supabase
    .from("chats")
    .select("*")
    .not("deleted_at", "is", null)
    .order("deleted_at", { ascending: false })
    .limit(500);
  if (error) throw error;
  return data ?? [];
}

/** Вернуть чат из корзины в список чатов. */
export function restoreTrashedChat(chatId: string) {
  return callFn<{ data?: { restored: boolean } }>("avito-api", { action: "restoreChat", chatId });
}

/** Удалить чат из корзины навсегда: чат, сообщения и связанные лиды. */
export function purgeChat(chatId: string) {
  return callFn<{ data?: { purged: boolean; deletedLeads?: number; reason?: string } }>(
    "avito-api",
    { action: "purgeChat", chatId },
  );
}

/** Удаление импортированных чатов старше N дней. Теперь перемещает их в корзину. */
export function cleanupChats(days = 90) {
  return callFn<{ data?: { deleted: number; trashed: number; days: number } }>("avito-api", { action: "cleanupChats", days });
}

export type IgnoredChat = { avito_chat_id: string; ignored_at: string };

export function listIgnoredChats() {
  return callFn<{ data?: { items?: IgnoredChat[] } }>("avito-api", { action: "ignoredChats" });
}

export function restoreChat(avitoChatId: string) {
  return callFn<{ data?: { restored: boolean } }>("avito-api", { action: "restoreChat", avitoChatId });
}

/**
 * Ручной ответ продавца покупателю (пункт 6.1): реальная отправка в Авито
 * через Edge-функцию avito-api (action sendMessage). Сервер сам: проверяет
 * лимит ручной отправки (20/мин, интервал 2–3 с), отправляет сообщение методом
 * /messenger/v1, записывает строку messages (role 'seller', avito_message_id,
 * status 'sent') с дедупликацией и гасит needs_attention. При ошибке
 * текст в поле ввода НЕ теряется — ChatView восстанавливает его.
 */
export async function sendSellerMessage(chatId: string, message: string, draftMessageId?: string) {
  const response = await callFn<{ data?: { sent: boolean; local?: boolean; avitoMessageId?: string | null; messageId?: string | null; duplicate?: boolean; pending?: boolean; needsSync?: boolean } }>(
    "avito-api",
    { action: "sendMessage", chatId, text: message, ...(draftMessageId ? { draftMessageId } : {}) },
  );
  // avito-api отвечает { data: { sent: true, ... } }; без разворота UI
  // показывал «не ушло», хотя сообщение уже было в Авито.
  return response.data ?? { sent: false };
}

/** Автопилот ИИ (пункт 6.3): текущее состояние тумблера (settings.autopilot_enabled). */
export function getAutopilot() { return callFn<{ autopilot: boolean }>("ai-chat", { action: "autopilot" }); }

/** Автопилот ИИ: включить/выключить автоматическую отправку ответов ИИ в Авито. */
export function setAutopilot(enabled: boolean) { return callFn<{ autopilot: boolean }>("ai-chat", { action: "autopilot", enabled }); }

/** Кандидат в лист ожидания, найденный сканированием чатов. */
export type WaitlistCandidate = {
  chatId: string;
  buyerName: string;
  product: string;
  productId: string | null;
  desired: string;
  quote: string;
  reason: string;
  kind: WaitlistKind;
  confidence: number;
  avitoChatId: string | null;
  alreadyExists: boolean;
};

export type WaitlistScanResult = {
  candidates: WaitlistCandidate[];
  scannedChats: number;
  candidateChats: number;
  existingCount: number;
  aiErrors: number;
};

/** Сканирование уже загруженных чатов за 7 или 30 дней. Ничего не отправляет. */
export function scanWaitlist(days: 7 | 30) {
  return callFn<WaitlistScanResult>("scan-waitlist", { days });
}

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

export async function loadMessages(chatId: string): Promise<Message[]> {
  const { data, error } = await supabase
    .from("messages")
    .select("*")
    .eq("chat_id", chatId)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) throw error;
  return (data ?? []).slice().sort((a, b) => (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0));
}
export async function loadChats(): Promise<Chat[]> {
  const { data, error } = await supabase
    .from("chats")
    .select("*")
    .is("deleted_at", null)
    .order("last_message_at", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw error;
  // updated_at — время синка, а не активность чата. Сортируем только по
  // последней активности Авито; чаты без времени уходят в конец.
  return (data ?? []).slice().sort((a, b) => {
    const at = Date.parse(a.last_message_at ?? "") || 0;
    const bt = Date.parse(b.last_message_at ?? "") || 0;
    if (bt !== at) return bt - at;
    return (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0);
  });
}
