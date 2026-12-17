/*
 * _shared/avito.ts — минимальный клиент API Авито для ai-chat (пункт 6.1).
 *
 * Нужен, чтобы ответы ИИ действительно уходили покупателям в Авито:
 *   getAvitoUserId()  — user id кабинета из /core/v1/accounts/self
 *                       (секрет AVITO_USER_ID — запасной, как в avito-api);
 *   sendAvitoMessage() — POST /messenger/v1/accounts/{user_id}/chats/
 *                       {chat_id}/messages — рабочий метод отправки.
 *
 * Основной кабинет (AVITO_CLIENT_ID/AVITO_CLIENT_SECRET) — тот же, из
 * которого avito-sync импортирует чаты, поэтому avito_chat_id совместим.
 * Токен client_credentials кэшируется в памяти инстанса на 23 часа
 * (жизь токена 24 ч — запас час, как в avito-api).
 *
 * Поведение при ошибках (пункт 6.1): HTTP 429 и 5xx — один автоповтор
 * через 2 секунды; затем ошибка с httpStatus и телом ответа Авито.
 * Вызывающий код сохраняет send_error (до 500 символов) и черновик/ошибку.
 * Секреты не логируются и не возвращаются.
 */

import { prepareMessageText } from "./message-text.ts";

export type AvitoSendFailure = Error & { httpStatus?: number; hint?: string; endpoint?: string; providerMessage?: string; providerBody?: string };

function fail(message: string, opts: { httpStatus?: number; hint?: string; endpoint?: string; providerMessage?: string; providerBody?: string } = {}): AvitoSendFailure {
  const err = new Error(message) as AvitoSendFailure;
  if (opts.httpStatus) err.httpStatus = opts.httpStatus;
  if (opts.hint) err.hint = opts.hint;
  if (opts.endpoint) err.endpoint = opts.endpoint;
  if (opts.providerMessage) err.providerMessage = opts.providerMessage;
  if (opts.providerBody) err.providerBody = opts.providerBody;
  return err;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Кэш access-токенов в памяти инстанса (ключ — «main»). */
const tokenCache = new Map<string, { token: string; expiresAt: number }>();
/** Кэш user id кабинета. */
const selfIdCache = new Map<string, number>();

/** Токен client_credentials для основного кабинета (кэш ~23 часа). */
export async function getAvitoToken(): Promise<string> {
  const cached = tokenCache.get("main");
  if (cached && Date.now() < cached.expiresAt) return cached.token;

  const clientId = (Deno.env.get("AVITO_CLIENT_ID") ?? "").trim();
  const clientSecret = (Deno.env.get("AVITO_CLIENT_SECRET") ?? "").trim();
  if (!clientId || !clientSecret) {
    throw fail("Секреты Авито не заданы: добавьте AVITO_CLIENT_ID и AVITO_CLIENT_SECRET в Supabase Secrets (Edge Functions → Secrets).", {
      hint: "Без ключей кабинета отправить сообщение покупателю в Авито невозможно.",
    });
  }

  const response = await fetch("https://api.avito.ru/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  if (!response.ok) {
    const raw = (await response.text().catch(() => "")).slice(0, 200);
    throw fail(`Авито не приняло ключи кабинета (HTTP ${response.status})${raw ? `: ${raw}` : ""}.`, {
      httpStatus: response.status,
      hint: "Проверьте в Supabase Secrets AVITO_CLIENT_ID и AVITO_CLIENT_SECRET: скопированы точно, без пробелов, приложение создано на developers.avito.ru.",
      endpoint: "https://api.avito.ru/token",
    });
  }
  const data = await response.json();
  const token = data?.access_token;
  if (typeof token !== "string" || !token) {
    throw fail("Авито не вернуло access_token — ключи не приняты.", {
      hint: "Проверьте AVITO_CLIENT_ID / AVITO_CLIENT_SECRET в Supabase Secrets.",
      endpoint: "https://api.avito.ru/token",
    });
  }
  const expiresIn = Number(data?.expires_in) > 0 ? Number(data.expires_in) : 86400;
  tokenCache.set("main", { token, expiresAt: Date.now() + Math.max(60, expiresIn - 3600) * 1000 });
  return token;
}

/** User id основного кабинета: профиль ключей, запасной — секрет AVITO_USER_ID. */
export async function getAvitoUserId(token: string): Promise<number> {
  const cached = selfIdCache.get("main");
  if (cached) return cached;
  try {
    const profile = await fetch("https://api.avito.ru/core/v1/accounts/self", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (profile.ok) {
      const data = await profile.json().catch(() => null) as { id?: number | string } | null;
      const id = Number(data?.id);
      if (Number.isFinite(id) && id > 0) {
        selfIdCache.set("main", id);
        return id;
      }
    }
  } catch {
    /* ниже — запасной вариант из Secrets */
  }
  const fallback = Number((Deno.env.get("AVITO_USER_ID") ?? "").trim());
  if (Number.isFinite(fallback) && fallback > 0) return fallback;
  throw fail("Не удалось определить user id кабинета Авито для отправки сообщения.", {
    hint: "Функция определяет его сама через /core/v1/accounts/self; проверьте ключи основного кабинета или задайте AVITO_USER_ID в Supabase Secrets.",
    endpoint: "https://api.avito.ru/core/v1/accounts/self",
  });
}

export type AvitoSendResult = {
  /** Идентификатор сообщения, присвоенный Авито (для дедупликации). */
  avitoMessageId: string | null;
  raw: Record<string, unknown>;
};

/**
 * Отправка сообщения в чат Авито (рабочая версия API: /messenger/v1).
 * HTTP 429/5xx повторяются один раз через 2 секунды (пункт 6.1).
 */
export async function sendAvitoMessage(
  token: string,
  userId: number,
  avitoChatId: string,
  rawText: string,
): Promise<AvitoSendResult> {
  let text: string;
  try {
    text = prepareMessageText(rawText);
  } catch (e) {
    throw fail(e instanceof Error ? e.message : "Некорректный текст сообщения.", { httpStatus: 400 });
  }

  const endpoint =
    `https://api.avito.ru/messenger/v1/accounts/${userId}/chats/${encodeURIComponent(avitoChatId)}/messages`;

  const call = () => fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ type: "text", message: { text } }),
  });

  let response = await call();
  if (response.status === 429 || response.status >= 500) {
    await sleep(2000);
    response = await call();
  }

  if (!response.ok) {
    const raw = (await response.text().catch(() => "")).slice(0, 500);
    throw fail(`Авито вернуло ${response.status} при отправке сообщения${raw ? `: ${raw}` : ""}.`, {
      httpStatus: response.status,
      hint: response.status === 429
        ? "Лимит запросов к мессенджеру Авито. Подождите около минуты и повторите."
        : "Проверьте, что чат принадлежит кабинету ключей и тариф допускает мессенджер API.",
      endpoint,
      providerMessage: raw,
      providerBody: raw,
    });
  }

  const data = await response.json().catch(() => null) as Record<string, unknown> | null;
  const id = data?.id
    ?? (data?.data as Record<string, unknown> | undefined)?.id
    ?? (data?.message as Record<string, unknown> | undefined)?.id;
  const avitoMessageId =
    typeof id === "string" ? id : typeof id === "number" ? String(id) : null;
  return { avitoMessageId, raw: data ?? {} };
}
