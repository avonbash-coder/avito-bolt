import { createClient } from "npm:@supabase/supabase-js@2";
import { corsPreflight, resolveCors } from "../_shared/cors.ts";
import { acquireSetPriceSlot, waitForMessageSlot } from "../_shared/rate-limit.ts";
import { prepareMessageText } from "../_shared/message-text.ts";

/*
 * avito-api — прямые запросы к API Авито (объявления, чаты, статистика,
 * отправка сообщений, смена цены, услуги продвижения).
 *
 * СЕКРЕТЫ (Supabase Dashboard → Edge Functions → Secrets):
 *   APP_SHARED_SECRET    — общий секрет приложения
 *   AVITO_CLIENT_ID      — Client ID основного кабинета
 *   AVITO_CLIENT_SECRET  — Client Secret основного кабинета
 *   AVITO_USER_ID        — User ID основного кабинета (необязательно:
 *                          user id определяется сам через /core/v1/accounts/self,
 *                          секрет используется как запасной)
 *   AVITO2_CLIENT_ID     — Client ID второго кабинета
 *   AVITO2_CLIENT_SECRET — Client Secret второго кабинета
 *   AVITO2_USER_ID       — User ID второго кабинета (необязательно)
 *   SITE_ORIGIN          — адрес сайта для строгого CORS (этап 1, пункт 6.4)
 *
 * Запрос { second: true } переключает на второй кабинет.
 * Значения секретов не логируются и не возвращаются клиенту.
 *
 * ДИАГНОСТИКА ОШИБОК: при сбое Avito возвращается
 * { error, httpStatus, hint, endpoint } — текст ошибки Авито и русская
 * подсказка, что делать. Ключи не передаются.
 *
 * ЭТАП 1 (пункты 6.1 / 6.3 / 6.4):
 *   - строгий CORS: разрешены SITE_ORIGIN и localhost:5173, прочие
 *     origins → HTTP 403 без CORS-заголовков;
 *   - sendMessage — реальная отправка сообщения продавца в Авито
 *     (метод /messenger/v1) + запись в messages (role 'seller',
 *     avito_message_id, status 'sent', дедупликация по (chat_id, avito_message_id))
 *     + гашение needs_attention; ручная отправка: 20 сообщений/мин,
 *     интервал 2–3 с (джиттер, короткая пауза ждётся на сервере),
 *     без тихих часов; сбои Авито 429/5xx — один автоповтор;
 *   - setPrice — отдельный бакет лимита (6/мин, интервал 3 с).
 */

type Headers = Record<string, string>;

function jsonResponse(payload: unknown, status = 200, cors: Headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Vary": "Origin" },
  });
}

function accessError(req: Request): string | null {
  const expected = Deno.env.get("APP_SHARED_SECRET");
  if (!expected) return "APP_SHARED_SECRET не задан в Supabase Secrets. Добавьте его: Edge Functions → Secrets.";
  const provided = req.headers.get("x-app-secret");
  if (provided !== expected) return "Доступ запрещён: неверный X-App-Secret.";
  return null;
}

/** Ошибка Avito с HTTP-статусом, подсказкой и эндпоинтом (без секретов). */
type AvitoFailure = Error & { httpStatus?: number; hint?: string; endpoint?: string; providerMessage?: string; providerBody?: string };

function fail(message: string, opts: { httpStatus?: number; hint?: string; endpoint?: string; providerMessage?: string; providerBody?: string } = {}): AvitoFailure {
  const err = new Error(message) as AvitoFailure;
  if (opts.httpStatus) err.httpStatus = opts.httpStatus;
  if (opts.hint) err.hint = opts.hint;
  if (opts.endpoint) err.endpoint = opts.endpoint;
  if (opts.providerMessage) err.providerMessage = opts.providerMessage;
  if (opts.providerBody) err.providerBody = opts.providerBody;
  return err;
}

function hintForStatus(status: number): string {
  if (status === 400) return "Авито отклонило запрос (HTTP 400). Чаще всего это неверный user id или параметры запроса. Проверьте, что AVITO_USER_ID (если задан) принадлежит кабинету, на который выпущены ключи.";
  if (status === 401) return "Авито не приняло ключи (HTTP 401). Проверьте в Supabase Secrets (Edge Functions → Secrets), что AVITO_CLIENT_ID и AVITO_CLIENT_SECRET скопированы точно, без пробелов, и приложение создано на developers.avito.ru. Для второго кабинета — AVITO2_CLIENT_ID и AVITO2_CLIENT_SECRET.";
  if (status === 403) return "Доступ запрещён (HTTP 403). Проверьте: 1) тариф аккаунта Авито включает этот метод API (статистика — на тарифах с аналитикой); 2) ключи выпущены именно на тот кабинет, где лежат объявления; 3) user id совпадает с кабинетом ключей.";
  if (status === 404) return "Метод не найден (HTTP 404). Чаще всего user id не совпадает с кабинетом, на который выпущены ключи. AVITO_USER_ID теперь необязателен — функция определяет user id сама через /core/v1/accounts/self.";
  if (status === 429) return "Слишком много запросов к Авито (HTTP 429): лимит около 25 запросов в минуту на метод. Подождите примерно минуту и нажмите «Обновить» ещё раз.";
  if (status >= 500) return `Сервисы Авито временно недоступны (HTTP ${status}). Попробуйте позже.`;
  return `Авито вернуло ошибку HTTP ${status}.`;
}

/** Разбирает ответ Авито при !ok в понятную ошибку: текст Авито + русская подсказка. */
async function avitoFailureFrom(response: Response, path: string): Promise<AvitoFailure> {
  const endpoint = `https://api.avito.ru${path}`;
  const raw = (await response.text().catch(() => "")).slice(0, 500);
  let providerMessage = "";
  try {
    const parsed = JSON.parse(raw);
    // Форматы ошибок Авито: { error: { code, message } }, { error: "...", detail: "..." }, { message, error_description }
    if (parsed?.error && typeof parsed.error === "object") {
      providerMessage = String(parsed.error.message ?? "");
    } else if (typeof parsed?.error === "string") {
      providerMessage = parsed.error;
    } else if (typeof parsed?.message === "string") {
      providerMessage = parsed.message;
    }
    if (!providerMessage && typeof parsed?.detail === "string") providerMessage = parsed.detail;
    if (!providerMessage && typeof parsed?.error_description === "string") providerMessage = parsed.error_description;
  } catch { providerMessage = raw; }
  const short = providerMessage ? providerMessage.slice(0, 500) : raw.slice(0, 500);
  const message = short ? `Авито вернуло ${response.status}: ${short}` : `Авито вернуло ${response.status}`;
  const err = fail(message, { httpStatus: response.status, hint: hintForStatus(response.status), endpoint, providerMessage, providerBody: raw });
  return err;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Запрос к API Авито. Для GET — один автоповтор через 1.5 с при HTTP 429. */
async function api(token: string, path: string, init?: RequestInit): Promise<unknown> {
  const call = () => fetch(`https://api.avito.ru${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  let response = await call();
  const isGet = !init?.method || init.method === "GET";
  if (response.status === 429 && isGet) {
    await sleep(1500);
    response = await call();
  }
  if (!response.ok) throw await avitoFailureFrom(response, path);
  return response.json();
}

/** Кэш access-токенов (client_credentials живёт 24 ч; берём с запасом — минус час). */
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

async function getToken(key: string, clientId: string, clientSecret: string, force = false): Promise<string> {
  const cached = tokenCache.get(key);
  if (!force && cached && Date.now() < cached.expiresAt) return cached.token;
  const response = await fetch("https://api.avito.ru/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
  });
  if (!response.ok) {
    const raw = (await response.text().catch(() => "")).slice(0, 200);
    throw fail(`Авито не приняло ключи кабинета (HTTP ${response.status})${raw ? `: ${raw}` : ""}.`, {
      httpStatus: response.status,
      hint: "Проверьте в Supabase Secrets Client ID и Client Secret этого кабинета: скопируйте точно, без пробелов; убедитесь, что приложение создано на developers.avito.ru и тариф аккаунта допускает API.",
      endpoint: "https://api.avito.ru/token",
    });
  }
  const data = await response.json();
  const token = data?.access_token;
  if (typeof token !== "string" || !token) throw fail("Авито не вернуло access_token — ключи не приняты.", { hint: "Проверьте AVITO_CLIENT_ID / AVITO_CLIENT_SECRET (для второго кабинета AVITO2_*) в Supabase Secrets." });
  const expiresIn = Number(data?.expires_in) > 0 ? Number(data.expires_in) : 86400;
  tokenCache.set(key, { token, expiresAt: Date.now() + Math.max(60, expiresIn - 3600) * 1000 });
  return token;
}

/** User id кабинета — из профиля ключей /core/v1/accounts/self (как в старом приложении). */
const selfCache = new Map<string, number>();

async function getSelfUserId(token: string, key: string): Promise<number | null> {
  const cached = selfCache.get(key);
  if (cached) return cached;
  try {
    const profile = await api(token, "/core/v1/accounts/self") as { id?: number | string };
    const id = Number(profile?.id);
    if (Number.isFinite(id) && id > 0) {
      selfCache.set(key, id);
      return id;
    }
  } catch { /* ниже подставим запасной user id из Secrets */ }
  return null;
}

type ListingLike = { id?: number | string; item_id?: number | string; title?: string; name?: string; price?: number; status?: string; views?: number; contacts?: number; favorites?: number; url?: string; [k: string]: unknown };

/** Список объявлений: старое (рабочее) приложение читает массив resources ?? items — повторяем ровно это. */
async function fetchItems(token: string): Promise<{ items: ListingLike[]; source: string }> {
  const raw = await api(token, "/core/v1/items?per_page=100") as ListingLike[] | { resources?: ListingLike[]; items?: ListingLike[] } | null;
  if (Array.isArray(raw)) return { items: raw, source: "array" };
  if (Array.isArray(raw?.resources)) return { items: raw!.resources!, source: "resources" };
  if (Array.isArray(raw?.items)) return { items: raw!.items!, source: "items" };
  return { items: [], source: "empty" };
}

const RU_DATE = (d: Date) => d.toISOString().slice(0, 10);

/** Статистика за 30 дней: POST /stats/v1/accounts/{user_id}/items, батчи по 20 id (как в старом приложении). */
async function fetchItemStats(token: string, userId: number, itemIds: number[]): Promise<{ byItem: Map<string, { v: number; c: number; f: number }>; status: number; hint: string }> {
  const byItem = new Map<string, { v: number; c: number; f: number }>();
  const dateTo = RU_DATE(new Date());
  const dateFrom = RU_DATE(new Date(Date.now() - 30 * 86400000));
  let status = 0;
  let hint = "";
  for (let i = 0; i < itemIds.length; i += 20) {
    const chunk = itemIds.slice(i, i + 20);
    try {
      const resp = await api(token, `/stats/v1/accounts/${userId}/items`, {
        method: "POST",
        body: JSON.stringify({ itemIds: chunk, dateFrom, dateTo }),
      }) as { result?: { items?: Array<{ itemId?: number | string; stats?: Array<Record<string, number>> }> }; items?: Array<{ itemId?: number | string; stats?: Array<Record<string, number>> }> };
      const arr = resp?.result?.items ?? resp?.items ?? [];
      for (const row of arr) {
        const key = String(row?.itemId ?? "");
        if (!key) continue;
        let v = 0, c = 0, f = 0;
        for (const d of Array.isArray(row?.stats) ? row.stats : []) {
          v += Number(d?.uniqViews ?? d?.views ?? 0);
          c += Number(d?.uniqContacts ?? d?.contacts ?? 0);
          f += Number(d?.uniqFavorites ?? d?.favorites ?? 0);
        }
        const prev = byItem.get(key) ?? { v: 0, c: 0, f: 0 };
        byItem.set(key, { v: prev.v + v, c: prev.c + c, f: prev.f + f });
      }
      status = 200;
    } catch (e) {
      const err = e as AvitoFailure;
      status = err.httpStatus ?? 0;
      if (status === 403) hint = "Статистика закрыта на текущем тарифе Авито (HTTP 403) — объявления показаны без цифр.";
      else hint = err.message || "Статистику получить не удалось — объявления показаны без цифр.";
      break; // деградируем честно: список объявлений важнее цифр
    }
  }
  return { byItem, status, hint };
}

type Body = Record<string, unknown>;

/** Все действия, требующие user id, получают его из профиля ключей; Secrets — запасной вариант. */
async function resolveUserId(token: string, key: string, fallback: string): Promise<number> {
  const selfId = await getSelfUserId(token, key);
  if (selfId) return selfId;
  const fb = Number(fallback);
  if (Number.isFinite(fb) && fb > 0) return fb;
  throw fail("Не удалось определить user id кабинета.", {
    hint: "Функция определяет user id сама через /core/v1/accounts/self — проверьте, что ключи этого кабинета заданы верно, или задайте AVITO_USER_ID (AVITO2_USER_ID) в Supabase Secrets.",
  });
}

/** POST сообщения в чат Авито (метод /messenger/v1) с одним автоповтором 429/5xx (пункт 6.1). */
async function postMessage(token: string, userId: number, avitoChatId: string, text: string): Promise<{ avitoMessageId: string | null }> {
  const path = `/messenger/v1/accounts/${userId}/chats/${encodeURIComponent(avitoChatId)}/messages`;
  const call = () => fetch(`https://api.avito.ru${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ type: "text", message: { text } }),
  });
  let response = await call();
  if (response.status === 429 || response.status >= 500) {
    await sleep(2000);
    response = await call();
  }
  if (!response.ok) throw await avitoFailureFrom(response, path);
  const data = await response.json().catch(() => null) as Record<string, unknown> | null;
  const id = data?.id
    ?? (data?.data as Record<string, unknown> | undefined)?.id
    ?? (data?.message as Record<string, unknown> | undefined)?.id;
  return { avitoMessageId: typeof id === "string" ? id : typeof id === "number" ? String(id) : null };
}

// Supabase JS без сгенерированных Database-типов выводит payload таблиц как never.
// Функция сама проверяет поля запросов, поэтому клиент здесь оставлен без generic-типа.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseClient = any;

/**
 * sendMessage (пункт 6.1): реальная отправка сообщения продавца в Авито.
 *   body: { action: "sendMessage", chatId: <uuid локального чата | avito_chat_id>, text }
 * Порядок: лимит ручной отправки (20/мин, джиттер 2–3 с) → отправка в Авито
 * (с автоповтором 429/5xx) → запись в messages (role 'seller',
 * avito_message_id, status 'sent', дедупликация по (chat_id, avito_message_id)) →
 * обновление chats (updated_at, needs_attention=false).
 * Локальный чат без avito_chat_id → просто запись в messages (status 'sent').
 * Ошибки лимитов — HTTP 429 с retry_after_s.
 */
function normalizeMessageText(value: string): string {
  return value.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

type SendTarget = { id: string; status: string; created_at: string };
type SendRow = SendTarget & { text?: string | null };

async function findSendTarget(
  supabase: SupabaseClient,
  chatId: string,
  text: string,
  draftMessageId: string | null,
): Promise<SendTarget | null> {
  if (draftMessageId) {
    const { data } = await supabase
      .from("messages")
      .select("id, status, created_at")
      .eq("id", draftMessageId)
      .eq("chat_id", chatId)
      .in("role", ["assistant", "seller"])
      .eq("is_test", false)
      .maybeSingle();
    return data ?? null;
  }

  const normalized = normalizeMessageText(text);
  if (!normalized) return null;
  const { data } = await supabase
    .from("messages")
    .select("id, status, created_at, text")
    .eq("chat_id", chatId)
    .in("role", ["assistant", "seller"])
    .in("status", ["draft", "pending", "failed"])
    .eq("is_test", false)
    .order("created_at", { ascending: false })
    .limit(10);
  const matches = ((data ?? []) as SendRow[]).filter((row) => normalizeMessageText(String(row.text ?? "")) === normalized);
  if (!matches.length) return null;
  return matches.find((row) => row.status === "pending") ?? matches[0];
}

async function findMessageByAvitoId(
  supabase: SupabaseClient,
  chatId: string,
  avitoMessageId: string,
): Promise<{ id: string } | null> {
  const { data } = await supabase
    .from("messages")
    .select("id")
    .eq("chat_id", chatId)
    .eq("avito_message_id", avitoMessageId)
    .limit(1)
    .maybeSingle();
  return data ?? null;
}

/**
 * sendMessage (пункт 6.1): реальная отправка сообщения продавца в Авито.
 *   body: { action: "sendMessage", chatId, text, draftMessageId? }
 *
 * Идемпотентность:
 * - перед отправкой строка переводится в pending (draft/failed можно claim-ить);
 * - свежий pending означает «уже отправляется» и Авито повторно не вызывается;
 * - после успеха строка получает seller/sent + avito_message_id;
 * - при ошибке явный 4xx → failed, сеть/5xx → pending для сверки синком.
 * Локальный чат без avito_chat_id остаётся обычной записью в базу.
 */
async function dispatchSendMessage(
  ctx: { token: string; key: string },
  supabase: SupabaseClient,
  body: Body,
  fallbackUserId: string,
  cors: Headers,
): Promise<Response> {
  let text: string;
  try {
    text = prepareMessageText(body.text);
  } catch (e) {
    return jsonResponse({ error: e instanceof Error ? e.message : "Некорректный текст сообщения.", httpStatus: 400 }, 400, cors);
  }

  const chatIdInput = String(body.chatId ?? "");
  if (!chatIdInput) {
    return jsonResponse({ error: "Не указан идентификатор чата (chatId).", httpStatus: 400 }, 400, cors);
  }
  const draftMessageId = typeof body.draftMessageId === "string" && body.draftMessageId.trim()
    ? body.draftMessageId.trim()
    : null;
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const isUuid = uuidRe.test(chatIdInput);

  let localChatId: string | null = null;
  let avitoChatId: string | null = null;
  if (isUuid) {
    const { data: chat, error: chatErr } = await supabase
      .from("chats").select("id, avito_chat_id").eq("id", chatIdInput).maybeSingle();
    if (chatErr) throw new Error(chatErr.message);
    if (!chat) return jsonResponse({ error: "Локальный чат не найден.", httpStatus: 404 }, 404, cors);
    localChatId = chat.id;
    avitoChatId = chat.avito_chat_id ?? null;
  } else {
    avitoChatId = chatIdInput;
  }

  if (avitoChatId && !localChatId) {
    const { data: chat } = await supabase
      .from("chats").select("id").eq("avito_chat_id", avitoChatId).maybeSingle();
    localChatId = chat?.id ?? null;
  }

  // Локальный диалог без привязки к Авито — просто пишем сообщение в базу.
  if (!avitoChatId) {
    if (!localChatId) {
      return jsonResponse({ error: "Для записи сообщения в базу нужен chatId локального чата.", httpStatus: 400 }, 400, cors);
    }
    const target = await findSendTarget(supabase, localChatId, text, draftMessageId);
    let messageId: string | null = null;
    if (target) {
      const { data: updated, error: updateErr } = await supabase
        .from("messages")
        .update({ role: "seller", text, status: "sent", send_error: null })
        .eq("id", target.id)
        .eq("chat_id", localChatId)
        .select("id")
        .maybeSingle();
      if (updateErr) throw new Error(updateErr.message);
      messageId = updated?.id ?? null;
    }
    if (!messageId) {
      const { data: saved, error: insErr } = await supabase
        .from("messages").insert({
          chat_id: localChatId,
          role: "seller",
          text,
          status: "sent",
          is_test: false,
        })
        .select("id").maybeSingle();
      if (insErr) throw new Error(insErr.message);
      messageId = saved?.id ?? null;
    }
    await supabase.from("chats").update({ needs_attention: false, updated_at: new Date().toISOString() }).eq("id", localChatId);
    await supabase.from("messages").delete().eq("chat_id", localChatId).eq("status", "draft");
    return jsonResponse({ data: { sent: false, local: true, messageId } }, 200, cors);
  }

  // Лимит ручной отправки проверяем до claim, чтобы не оставить pending.
  const slot = await waitForMessageSlot(supabase, 30_000, "manual");
  if (!slot.ok) {
    const d = slot.decision;
    return jsonResponse({
      error: d.reason === "rate_limit"
        ? "Лимит ручной отправки (20 в минуту) исчерпан — подождите немного и повторите."
        : "Отправка сейчас невозможна: предыдущее сообщение ушло только что (интервал между ручными сообщениями 2–3 секунды).",
      httpStatus: 429,
      rateLimited: true,
      retry_after_s: d.retryAfterSec ?? Math.ceil((d.waitMs ?? 3000) / 1000),
      hint: "Ручная отправка: до 20 сообщений в минуту и пауза 2–3 секунды между сообщениями. Тихие часы на ручную отправку не действуют.",
    }, 429, cors);
  }

  let claimedId: string | null = null;
  let duplicate = false;
  if (localChatId) {
    const target = await findSendTarget(supabase, localChatId, text, draftMessageId);
    if (target) {
      if (target.status === "pending") {
        const ageMs = Date.now() - (Date.parse(target.created_at) || 0);
        if (ageMs < 60_000) {
          return jsonResponse({ data: { sent: false, pending: true, duplicate: true, messageId: target.id } }, 200, cors);
        }
      }
      if (target.status === "sent") {
        await supabase.from("messages").delete().eq("chat_id", localChatId).eq("status", "draft");
        return jsonResponse({ data: { sent: true, duplicate: true, messageId: target.id } }, 200, cors);
      }
      const { data: claimed } = await supabase
        .from("messages")
        .update({ status: "pending", send_error: null })
        .eq("id", target.id)
        .eq("chat_id", localChatId)
        .in("status", ["draft", "failed", "pending"])
        .select("id")
        .maybeSingle();
      claimedId = claimed?.id ?? null;
      if (!claimedId) {
        const again = await findSendTarget(supabase, localChatId, text, draftMessageId);
        if (again?.status === "pending") {
          return jsonResponse({ data: { sent: false, pending: true, duplicate: true, messageId: again.id } }, 200, cors);
        }
        if (again?.status === "sent") {
          await supabase.from("messages").delete().eq("chat_id", localChatId).eq("status", "draft");
          return jsonResponse({ data: { sent: true, duplicate: true, messageId: again.id } }, 200, cors);
        }
      }
    }
    if (!claimedId) {
      const { data: inserted, error: claimErr } = await supabase
        .from("messages")
        .insert({ chat_id: localChatId, role: "seller", text, status: "pending", is_test: false })
        .select("id")
        .maybeSingle();
      if (claimErr) throw new Error(claimErr.message);
      claimedId = inserted?.id ?? null;
    }
  }

  const userId = await resolveUserId(ctx.token, ctx.key, fallbackUserId);
  let avitoMessageId: string | null = null;
  try {
    ({ avitoMessageId } = await postMessage(ctx.token, userId, avitoChatId, text));
  } catch (e) {
    const err = e as AvitoFailure;
    if (localChatId && claimedId) {
      const status = err?.httpStatus;
      const permanent = typeof status === "number" && status >= 400 && status < 500 && status !== 429;
      const errorText = (err?.providerBody || err?.providerMessage || (e instanceof Error ? e.message : "Ошибка отправки")).slice(0, 500);
      await supabase.from("messages").update({
        status: permanent ? "failed" : "pending",
        send_error: errorText,
      }).eq("id", claimedId).eq("chat_id", localChatId);
      await supabase.from("chats").update({ needs_attention: true, updated_at: new Date().toISOString() }).eq("id", localChatId);
    }
    throw e;
  }

  let messageId: string | null = claimedId;
  if (localChatId) {
    const normalizedId = typeof avitoMessageId === "string" ? avitoMessageId.trim() : "";
    if (!normalizedId) {
      if (claimedId) {
        await supabase.from("messages").update({
          status: "failed",
          send_error: "Авито приняло сообщение, но не вернуло id. Синхронизация подтянет его по тексту.",
        }).eq("id", claimedId).eq("chat_id", localChatId);
      }
      await supabase.from("chats").update({ needs_attention: false, updated_at: new Date().toISOString() }).eq("id", localChatId);
      await supabase.from("messages").delete().eq("chat_id", localChatId).eq("status", "draft");
      return jsonResponse({ data: { sent: true, avitoMessageId: null, messageId, needsSync: true } }, 200, cors);
    }

    if (claimedId) {
      const { data: updated, error: updateErr } = await supabase
        .from("messages")
        .update({
          role: "seller",
          status: "sent",
          avito_message_id: normalizedId,
          send_error: null,
        })
        .eq("id", claimedId)
        .eq("chat_id", localChatId)
        .select("id")
        .maybeSingle();
      if (updateErr) {
        if ((updateErr as { code?: string }).code !== "23505") throw new Error(updateErr.message);
        const existing = await findMessageByAvitoId(supabase, localChatId, normalizedId);
        if (existing && existing.id !== claimedId) {
          await supabase.from("messages").delete().eq("id", claimedId).eq("chat_id", localChatId);
          messageId = existing.id;
          duplicate = true;
        }
      } else {
        messageId = updated?.id ?? null;
      }
    }

    if (!messageId) {
      const existing = await findMessageByAvitoId(supabase, localChatId, normalizedId);
      if (existing) {
        messageId = existing.id;
        duplicate = true;
      } else {
        const { data: saved, error: insErr } = await supabase
          .from("messages")
          .insert({
            chat_id: localChatId,
            role: "seller",
            text,
            status: "sent",
            avito_message_id: normalizedId,
            is_test: false,
          })
          .select("id")
          .maybeSingle();
        if (insErr) {
          if ((insErr as { code?: string }).code === "23505") {
            const again = await findMessageByAvitoId(supabase, localChatId, normalizedId);
            messageId = again?.id ?? null;
            duplicate = true;
          } else {
            throw new Error(insErr.message);
          }
        } else {
          messageId = saved?.id ?? null;
        }
      }
    }

    await supabase.from("chats").update({ needs_attention: false, updated_at: new Date().toISOString() }).eq("id", localChatId);
    await supabase.from("messages").delete().eq("chat_id", localChatId).eq("status", "draft");
  }

  return jsonResponse({ data: { sent: true, avitoMessageId, messageId, duplicate } }, 200, cors);
}

/** Локальные действия с чатами: не требуют токена Авито. */
async function dispatchChatAdmin(
  supabase: SupabaseClient,
  body: Body,
  cors: Headers,
): Promise<Response> {
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  if (body.action === "deleteChat") {
    const input = String(body.chatId ?? "").trim();
    if (!input) return jsonResponse({ error: "Не указан идентификатор чата (chatId)." }, 400, cors);

    let localId = uuidRe.test(input) ? input : null;
    if (!localId) {
      const { data: found } = await supabase
        .from("chats").select("id").eq("avito_chat_id", input).maybeSingle();
      localId = found?.id ?? null;
    }
    if (!localId) return jsonResponse({ error: "Чат не найден." }, 404, cors);

    const { data, error } = await supabase.rpc("rpc_trash_chat", { p_chat_id: localId, p_reason: "manual" });
    if (error) throw new Error(error.message);
    return jsonResponse({ data: { ...(data ?? {}), deleted: true, ignored: false } }, 200, cors);
  }

  if (body.action === "purgeChat") {
    const chatId = String(body.chatId ?? "").trim();
    if (!uuidRe.test(chatId)) return jsonResponse({ error: "Не указан идентификатор чата (chatId)." }, 400, cors);
    const { data, error } = await supabase.rpc("rpc_purge_chat", { p_chat_id: chatId });
    if (error) throw new Error(error.message);
    return jsonResponse({ data }, 200, cors);
  }

  if (body.action === "cleanupChats") {
    const raw = Number(body.days ?? 90);
    const days = Number.isFinite(raw) ? Math.min(3650, Math.max(1, Math.round(raw))) : 90;
    const { data, error } = await supabase.rpc("rpc_cleanup_old_chats", { p_days: days });
    if (error) throw new Error(error.message);
    const trashed = Number(data) || 0;
    return jsonResponse({ data: { deleted: trashed, trashed, days } }, 200, cors);
  }

  if (body.action === "ignoredChats") {
    const { data, error } = await supabase
      .from("ignored_chats")
      .select("avito_chat_id, ignored_at")
      .order("ignored_at", { ascending: false })
      .limit(500);
    if (error) throw new Error(error.message);
    return jsonResponse({ data: { items: data ?? [] } }, 200, cors);
  }

  if (body.action === "restoreChat") {
    const chatId = String(body.chatId ?? "").trim();
    if (chatId) {
      if (!uuidRe.test(chatId)) return jsonResponse({ error: "Некорректный chatId." }, 400, cors);
      const { data, error } = await supabase.rpc("rpc_restore_chat", { p_chat_id: chatId });
      if (error) throw new Error(error.message);
      return jsonResponse({ data: { restored: data === true } }, 200, cors);
    }
    const avitoChatId = String(body.avitoChatId ?? "").trim();
    if (!avitoChatId) return jsonResponse({ error: "Не указан chatId или avitoChatId." }, 400, cors);
    const { data, error } = await supabase.rpc("rpc_restore_ignored_chat", { p_avito_chat_id: avitoChatId });
    if (error) throw new Error(error.message);
    return jsonResponse({ data: { restored: data === true } }, 200, cors);
  }

  return jsonResponse({ error: "Неизвестное действие с чатами." }, 400, cors);
}

async function dispatch(ctx: { token: string; key: string }, body: Body, fallbackUserId: string, supabase: SupabaseClient): Promise<unknown> {
  const { token, key } = ctx;
  const second = body.second === true;

  if (body.action === "items") {
    // Ровно тот же запрос, что в рабочем старом приложении: без user_id в query.
    return await fetchItems(token);
  }

  if (body.action === "itemsWithStats") {
    const list = await fetchItems(token);
    const userId = await resolveUserId(token, key, fallbackUserId);
    const itemIds = list.items
      .map((it) => Number(it.id ?? it.item_id))
      .filter((n) => Number.isFinite(n) && n > 0);
    const stats = itemIds.length ? await fetchItemStats(token, userId, itemIds) : { byItem: new Map<string, { v: number; c: number; f: number }>(), status: 0, hint: itemIds.length ? "" : "Нет идентификаторов объявлений — статистика не запрошена." };
    const items = list.items.map((it) => {
      const s = stats.byItem.get(String(it.id ?? it.item_id));
      return s ? { ...it, views: s.v, contacts: s.c, favorites: s.f } : it;
    });
    return {
      items,
      meta: {
        itemCount: items.length,
        source: list.source,
        statsOk: stats.status === 200,
        statsStatus: stats.status,
        statsHint: stats.hint,
        userId,
        cabinet: second ? "second" : "main",
      },
    };
  }

  if (body.action === "orders") {
    const userId = await resolveUserId(token, key, fallbackUserId);
    return await api(token, `/messenger/v2/accounts/${userId}/chats?unread_only=false&limit=100`);
  }

  if (body.action === "stats") {
    const userId = await resolveUserId(token, key, fallbackUserId);
    const ids = Array.isArray(body.itemIds) ? (body.itemIds as unknown[]).map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
    if (!ids.length) throw fail("Не указан список идентификаторов объявлений (itemIds).", { hint: "Действие stats требует itemIds: [id1, id2, ...]. Для готового списка с просмотрами используйте действие itemsWithStats." });
    const stats = await fetchItemStats(token, userId, ids);
    return { byItem: Object.fromEntries(stats.byItem), status: stats.status, hint: stats.hint, dateFrom: RU_DATE(new Date(Date.now() - 30 * 86400000)), dateTo: RU_DATE(new Date()) };
  }

  if (body.action === "searchQueries") return await api(token, `/analytics/v1/search_queries`);

  if (body.action === "setPrice") {
    // POST /core/v1/items/{item_id}/update_price — тело { price: integer }
    const itemId = Number(body.itemId);
    const price = Math.round(Number(body.price));
    if (!Number.isFinite(itemId) || itemId <= 0) throw fail("Не указан идентификатор объявления (itemId).");
    if (!Number.isFinite(price) || price <= 0) throw fail("Цена должна быть положительным числом.");

    // Отдельный лимит на смену цены (пункт 6.3): 6/мин, интервал 3 с.
    // Короткую паузу (≤5 с) ждём здесь, иначе HTTP 429 вызывающему коду.
    let slot = await acquireSetPriceSlot(supabase);
    if (!slot.allowed && slot.reason === "too_soon" && (slot.waitMs ?? 0) <= 5_000) {
      await sleep(slot.waitMs ?? 0);
      slot = await acquireSetPriceSlot(supabase);
    }
    if (!slot.allowed) {
      throw fail("Лимит смены цены (6 в минуту) исчерпан — подождите немного и повторите.", {
        httpStatus: 429,
        hint: "Смена цены — отдельный лимит, чтобы частые правки не выглядели для Авито как автоматический бот.",
      });
    }

    return await api(token, `/core/v1/items/${itemId}/update_price`, { method: "POST", body: JSON.stringify({ price }) });
  }

  if (body.action === "itemInfo") {
    // GET /core/v1/accounts/{user_id}/items/{item_id}/ — название, описание, цена и т.д.
    const userId = await resolveUserId(token, key, fallbackUserId);
    const itemId = Number(body.itemId);
    if (!Number.isFinite(itemId) || itemId <= 0) throw fail("Не указан идентификатор объявления (itemId).");
    return await api(token, `/core/v1/accounts/${userId}/items/${itemId}/`);
  }

  if (body.action === "vasPrices") {
    // POST /core/v1/accounts/{user_id}/price/vas — цены услуг продвижения (VAS) для объявления.
    // Только ЧТЕНИЕ цен: применять услуги (списание денег) помощник не будет.
    const userId = await resolveUserId(token, key, fallbackUserId);
    const itemId = Number(body.itemId);
    if (!Number.isFinite(itemId) || itemId <= 0) throw fail("Не указан идентификатор объявления (itemId).");
    return await api(token, `/core/v1/accounts/${userId}/price/vas`, { method: "POST", body: JSON.stringify({ item_ids: [itemId] }) });
  }

  throw fail("Неизвестное действие Авито");
}

function errorResponse(e: unknown, cors: Headers = {}): Response {
  const err = e as AvitoFailure & { rateLimited?: boolean; retryAfterSec?: number };
  const message = err instanceof Error ? err.message : String(e);
  console.error("[avito-api] Avito request failed", {
    httpStatus: err?.httpStatus ?? null,
    endpoint: err?.endpoint ?? null,
    error: message.slice(0, 500),
    providerBody: err?.providerBody?.slice(0, 500) ?? null,
  });
  const payload: Record<string, unknown> = { error: message };
  if (err?.httpStatus) payload.httpStatus = err.httpStatus;
  if (err?.hint) payload.hint = err.hint;
  if (err?.endpoint) payload.endpoint = err.endpoint;
  if (err?.providerMessage) payload.providerMessage = err.providerMessage;
  if (err?.rateLimited) payload.rateLimited = true;
  if (err?.retryAfterSec) payload.retry_after_s = err.retryAfterSec;
  // Сохраняем 400/401/403/404 Авито, 429 — лимит, 5xx/сеть — 502. Всегда JSON + CORS.
  const status = err?.httpStatus === 429
    ? 429
    : err?.httpStatus && err.httpStatus >= 400 && err.httpStatus < 500
      ? err.httpStatus
      : 502;
  return jsonResponse(payload, status, cors);
}

Deno.serve(async (req: Request) => {
  // Preflight и строгий CORS (пункт 6.4): неизвестный origin → 403.
  if (req.method === "OPTIONS") return corsPreflight(req);
  const cors = resolveCors(req);
  if (!cors.ok) return cors.response;
  const corsHeaders = cors.ok ? cors.headers : {};

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401, corsHeaders);

  try {
    const body: Body = await req.json().catch(() => ({}));

    // Удаление/очистка чатов работают только с базой и не требуют ключей Авито.
    const chatAdminActions = new Set(["deleteChat", "purgeChat", "cleanupChats", "ignoredChats", "restoreChat"]);
    if (chatAdminActions.has(String(body.action ?? ""))) {
      const admin = createClient(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      );
      return await dispatchChatAdmin(admin, body, corsHeaders);
    }

    const second = body.second === true;
    const key = second ? "cabinet2" : "cabinet1";
    const clientId = (Deno.env.get(second ? "AVITO2_CLIENT_ID" : "AVITO_CLIENT_ID") ?? "").trim();
    const clientSecret = (Deno.env.get(second ? "AVITO2_CLIENT_SECRET" : "AVITO_CLIENT_SECRET") ?? "").trim();
    const fallbackUserId = (Deno.env.get(second ? "AVITO2_USER_ID" : "AVITO_USER_ID") ?? "").trim();

    if (!clientId || !clientSecret) {
      return jsonResponse({ error: second
        ? "Секреты второго кабинета не заданы: добавьте AVITO2_CLIENT_ID и AVITO2_CLIENT_SECRET в Supabase Secrets."
        : "Секреты Авито не заданы: добавьте AVITO_CLIENT_ID и AVITO_CLIENT_SECRET в Supabase Secrets." }, 400, corsHeaders);
    }

    // Клиент базы нужен действиям с лимитами и записью (sendMessage/setPrice).
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // sendMessage — особый поток ответов (429/404/дедупликация), обрабатываем отдельно.
    if (body.action === "sendMessage") {
      const ctx = { key, token: await getToken(key, clientId, clientSecret) };
      try {
        return await dispatchSendMessage(ctx, supabase, body, fallbackUserId, corsHeaders);
      } catch (e) {
        // Токен мог устареть или ключи сменили — сбрасываем кэш и пробуем один раз заново.
        if ((e as AvitoFailure)?.httpStatus === 401) {
          tokenCache.delete(key);
          selfCache.delete(key);
          const freshCtx = { key, token: await getToken(key, clientId, clientSecret, true) };
          return await dispatchSendMessage(freshCtx, supabase, body, fallbackUserId, corsHeaders);
        }
        return errorResponse(e, corsHeaders);
      }
    }

    const ctx = { key, token: await getToken(key, clientId, clientSecret) };
    try {
      const data = await dispatch(ctx, body, fallbackUserId, supabase);
      return jsonResponse({ data }, 200, corsHeaders);
    } catch (e) {
      // Токен мог устареть или ключи сменили — сбрасываем кэш и пробуем один раз заново.
      if ((e as AvitoFailure)?.httpStatus === 401) {
        tokenCache.delete(key);
        selfCache.delete(key);
        const freshCtx = { key, token: await getToken(key, clientId, clientSecret, true) };
        const data = await dispatch(freshCtx, body, fallbackUserId, supabase);
        return jsonResponse({ data }, 200, corsHeaders);
      }
      throw e;
    }
  } catch (error) {
    return errorResponse(error, corsHeaders);
  }
});
