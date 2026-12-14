/*
 * avito-api — прямые запросы к API Авито (объявления, чаты, статистика,
 * отправка сообщений, поисковые запросы, смена цены, услуги продвижения).
 *
 * СЕКРЕТЫ (Supabase Dashboard → Edge Functions → Secrets):
 *   APP_SHARED_SECRET    — общий секрет приложения
 *   AVITO_CLIENT_ID      — Client ID основного кабинета
 *   AVITO_CLIENT_SECRET  — Client Secret основного кабинета
 *   AVITO_USER_ID        — User ID основного кабинета
 *   AVITO2_CLIENT_ID     — Client ID второго кабинета (аналитика)
 *   AVITO2_CLIENT_SECRET — Client Secret второго кабинета
 *   AVITO2_USER_ID       — User ID второго кабинета
 *   SITE_ORIGIN          — (необязательно) строгий CORS
 *
 * Запрос { second: true } переключает на второй кабинет.
 * Значения секретов не логируются и не возвращаются клиенту.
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

async function api(token: string, path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(`https://api.avito.ru${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!response.ok) throw new Error(`Авито вернуло ${response.status}: ${(await response.text()).slice(0, 240)}`);
  return response.json();
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401);

  try {
    const body = await req.json().catch(() => ({}));

    const second = body.second === true;
    const clientId = (Deno.env.get(second ? "AVITO2_CLIENT_ID" : "AVITO_CLIENT_ID") ?? "").trim();
    const clientSecret = (Deno.env.get(second ? "AVITO2_CLIENT_SECRET" : "AVITO_CLIENT_SECRET") ?? "").trim();
    const userId = (Deno.env.get(second ? "AVITO2_USER_ID" : "AVITO_USER_ID") ?? "").trim();

    if (!clientId || !clientSecret || !userId) {
      return jsonResponse({ error: second
        ? "Секреты второго кабинета не заданы: добавьте AVITO2_CLIENT_ID, AVITO2_CLIENT_SECRET и AVITO2_USER_ID в Supabase Secrets."
        : "Секреты Авито не заданы: добавьте AVITO_CLIENT_ID, AVITO_CLIENT_SECRET и AVITO_USER_ID в Supabase Secrets." }, 400);
    }

    const tokenResponse = await fetch("https://api.avito.ru/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
    });
    if (!tokenResponse.ok) throw new Error(`Не удалось авторизоваться в Авито (${tokenResponse.status}). Проверьте Client ID и Client Secret в Secrets.`);
    const tokenData = await tokenResponse.json();
    const token = tokenData.access_token as string;

    let data: unknown;
    if (body.action === "items") data = await api(token, `/core/v1/items?user_id=${encodeURIComponent(userId)}&per_page=100`);
    else if (body.action === "orders") data = await api(token, `/messenger/v2/accounts/${encodeURIComponent(userId)}/chats?unread_only=false&limit=100`);
    else if (body.action === "stats") data = await api(token, `/stats/v1/accounts/${encodeURIComponent(userId)}/items`);
    else if (body.action === "sendMessage") data = await api(token, `/messenger/v1/accounts/${encodeURIComponent(userId)}/chats/${encodeURIComponent(body.chatId)}/messages/`, { method: "POST", body: JSON.stringify({ message: { text: body.text } }) });
    else if (body.action === "searchQueries") data = await api(token, `/analytics/v1/search_queries`);
    else if (body.action === "setPrice") {
      // POST /core/v1/items/{item_id}/update_price — тело { price: integer }
      const itemId = Number(body.itemId);
      const price = Math.round(Number(body.price));
      if (!Number.isFinite(itemId) || itemId <= 0) return jsonResponse({ error: "Не указан идентификатор объявления (itemId)." }, 400);
      if (!Number.isFinite(price) || price <= 0) return jsonResponse({ error: "Цена должна быть положительным числом." }, 400);
      data = await api(token, `/core/v1/items/${itemId}/update_price`, { method: "POST", body: JSON.stringify({ price }) });
    }
    else if (body.action === "itemInfo") {
      // GET /core/v1/accounts/{user_id}/items/{item_id}/ — название, описание, цена и т.д.
      const itemId = Number(body.itemId);
      if (!Number.isFinite(itemId) || itemId <= 0) return jsonResponse({ error: "Не указан идентификатор объявления (itemId)." }, 400);
      data = await api(token, `/core/v1/accounts/${encodeURIComponent(userId)}/items/${itemId}/`);
    }
    else if (body.action === "vasPrices") {
      // POST /core/v1/accounts/{user_id}/price/vas — цены услуг продвижения (VAS) для объявления.
      // Только ЧТЕНИЕ цен: применять услуги (списание денег) помощник не будет.
      const itemId = Number(body.itemId);
      if (!Number.isFinite(itemId) || itemId <= 0) return jsonResponse({ error: "Не указан идентификатор объявления (itemId)." }, 400);
      data = await api(token, `/core/v1/accounts/${encodeURIComponent(userId)}/price/vas`, { method: "POST", body: JSON.stringify({ item_ids: [itemId] }) });
    }
    else return jsonResponse({ error: "Неизвестное действие Авито" }, 400);

    return jsonResponse({ data });
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
