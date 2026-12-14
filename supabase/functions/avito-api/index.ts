/*
 * avito-api — прямые запросы к API Авито (объявления, чаты, статистика,
 * отправка сообщений, смена цены, услуги продвижения).
 *
 * СЕКРЕТЫ (Supabase Dashboard → Edge Functions → Secrets):
 *   APP_SHARED_SECRET    — общий секрет приложения
 *   AVITO_CLIENT_ID      — Client ID основного кабинета
 *   AVITO_CLIENT_SECRET  — Client Secret основного кабинета
 *   AVITO_USER_ID        — User ID основного кабинета (необязательно:
 *                          user id теперь определяется сам через /core/v1/accounts/self,
 *                          как в рабочем старом приложении; секрет используется как запасной)
 *   AVITO2_CLIENT_ID     — Client ID второго кабинета
 *   AVITO2_CLIENT_SECRET — Client Secret второго кабинета
 *   AVITO2_USER_ID       — User ID второго кабинета (необязательно)
 *   SITE_ORIGIN          — (необязательно) строгий CORS
 *
 * Запрос { second: true } переключает на второй кабинет.
 * Значения секретов не логируются и не возвращаются клиенту.
 *
 * Диагностика ошибок: при сбое Avito возвращается { error, httpStatus, hint, endpoint }
 * — текст ошибки Авито и русская подсказка, что делать. Ключи не передаются.
 */

const corsHeaders = {
  "Access-Control-Allow-Origin": Deno.env.get("SITE_ORIGIN") ?? "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey, X-App-Secret",
};

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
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
type AvitoFailure = Error & { httpStatus?: number; hint?: string; endpoint?: string; providerMessage?: string };

function fail(message: string, opts: { httpStatus?: number; hint?: string; endpoint?: string; providerMessage?: string } = {}): AvitoFailure {
  const err = new Error(message) as AvitoFailure;
  if (opts.httpStatus) err.httpStatus = opts.httpStatus;
  if (opts.hint) err.hint = opts.hint;
  if (opts.endpoint) err.endpoint = opts.endpoint;
  if (opts.providerMessage) err.providerMessage = opts.providerMessage;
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
  const raw = (await response.text().catch(() => "")).slice(0, 400);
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
  const short = providerMessage ? providerMessage.slice(0, 200) : raw.slice(0, 200);
  const message = short ? `Авито вернуло ${response.status}: ${short}` : `Авито вернуло ${response.status}`;
  const err = fail(message, { httpStatus: response.status, hint: hintForStatus(response.status), endpoint, providerMessage });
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

async function dispatch(ctx: { token: string; key: string }, body: Body, fallbackUserId: string): Promise<unknown> {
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

  if (body.action === "sendMessage") {
    const userId = await resolveUserId(token, key, fallbackUserId);
    const chatId = String(body.chatId ?? "");
    const text = String(body.text ?? "");
    if (!chatId) throw fail("Не указан идентификатор чата (chatId).");
    if (!text) throw fail("Пустой текст сообщения.");
    return await api(token, `/messenger/v1/accounts/${userId}/chats/${encodeURIComponent(chatId)}/messages/`, { method: "POST", body: JSON.stringify({ message: { text } }) });
  }

  if (body.action === "searchQueries") return await api(token, `/analytics/v1/search_queries`);

  if (body.action === "setPrice") {
    // POST /core/v1/items/{item_id}/update_price — тело { price: integer }
    const itemId = Number(body.itemId);
    const price = Math.round(Number(body.price));
    if (!Number.isFinite(itemId) || itemId <= 0) throw fail("Не указан идентификатор объявления (itemId).");
    if (!Number.isFinite(price) || price <= 0) throw fail("Цена должна быть положительным числом.");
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

function errorResponse(e: unknown): Response {
  const err = e as AvitoFailure;
  const payload: Record<string, unknown> = { error: err instanceof Error ? err.message : String(e) };
  if (err?.httpStatus) payload.httpStatus = err.httpStatus;
  if (err?.hint) payload.hint = err.hint;
  if (err?.endpoint) payload.endpoint = err.endpoint;
  if (err?.providerMessage) payload.providerMessage = err.providerMessage;
  return jsonResponse(payload, 502);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401);

  try {
    const body: Body = await req.json().catch(() => ({}));

    const second = body.second === true;
    const key = second ? "cabinet2" : "cabinet1";
    const clientId = (Deno.env.get(second ? "AVITO2_CLIENT_ID" : "AVITO_CLIENT_ID") ?? "").trim();
    const clientSecret = (Deno.env.get(second ? "AVITO2_CLIENT_SECRET" : "AVITO_CLIENT_SECRET") ?? "").trim();
    const fallbackUserId = (Deno.env.get(second ? "AVITO2_USER_ID" : "AVITO_USER_ID") ?? "").trim();

    if (!clientId || !clientSecret) {
      return jsonResponse({ error: second
        ? "Секреты второго кабинета не заданы: добавьте AVITO2_CLIENT_ID и AVITO2_CLIENT_SECRET в Supabase Secrets."
        : "Секреты Авито не заданы: добавьте AVITO_CLIENT_ID и AVITO_CLIENT_SECRET в Supabase Secrets." }, 400);
    }

    const ctx = { key, token: await getToken(key, clientId, clientSecret) };
    try {
      const data = await dispatch(ctx, body, fallbackUserId);
      return jsonResponse({ data });
    } catch (e) {
      // Токен мог устареть или ключи сменили — сбрасываем кэш и пробуем один раз заново.
      if ((e as AvitoFailure)?.httpStatus === 401) {
        tokenCache.delete(key);
        selfCache.delete(key);
        const freshCtx = { key, token: await getToken(key, clientId, clientSecret, true) };
        const data = await dispatch(freshCtx, body, fallbackUserId);
        return jsonResponse({ data });
      }
      throw e;
    }
  } catch (error) {
    return errorResponse(error);
  }
});
