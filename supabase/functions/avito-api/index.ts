import { createClient } from "npm:@supabase/supabase-js@2";
const corsHeaders = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey" };
async function api(token: string, path: string, init?: RequestInit): Promise<unknown> { const response = await fetch(`https://api.avito.ru${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init?.headers ?? {}) } }); if (!response.ok) throw new Error(`Авито вернуло ${response.status}: ${(await response.text()).slice(0, 240)}`); return response.json(); }
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });
  try {
    const body = await req.json().catch(() => ({}));
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const second = body.second === true;
    const columns = second ? "avito2_client_id,avito2_client_secret,avito2_user_id" : "avito_client_id,avito_client_secret,avito_user_id";
    const { data: settings } = await supabase.from("settings").select(columns).eq("id", 1).maybeSingle();
    const clientId = second ? settings?.avito2_client_id : settings?.avito_client_id;
    const clientSecret = second ? settings?.avito2_client_secret : settings?.avito_client_secret;
    const userId = second ? settings?.avito2_user_id : settings?.avito_user_id;
    if (!clientId || !clientSecret || !userId) throw new Error(second ? "Заполните Client ID, Client Secret и User ID второго кабинета (Кабинет аналитики) в настройках." : "Заполните Client ID, Client Secret и User ID в настройках.");
    const tokenResponse = await fetch("https://api.avito.ru/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }) });
    if (!tokenResponse.ok) throw new Error(`Не удалось авторизоваться в Авито (${tokenResponse.status})`);
    const tokenData = await tokenResponse.json();
    const token = tokenData.access_token as string;
    const uid = userId as string;
    let data: unknown;
    if (body.action === "items") data = await api(token, `/core/v1/items?user_id=${encodeURIComponent(uid)}&per_page=100`);
    else if (body.action === "orders") data = await api(token, `/messenger/v2/accounts/${encodeURIComponent(uid)}/chats?unread_only=false&limit=100`);
    else if (body.action === "stats") data = await api(token, `/stats/v1/accounts/${encodeURIComponent(uid)}/items`);
    else if (body.action === "sendMessage") data = await api(token, `/messenger/v1/accounts/${encodeURIComponent(uid)}/chats/${encodeURIComponent(body.chatId)}/messages/`, { method: "POST", body: JSON.stringify({ message: { text: body.text } }) });
    else if (body.action === "searchQueries") data = await api(token, `/analytics/v1/search_queries`);
    else throw new Error("Неизвестное действие Авито");
    return new Response(JSON.stringify({ data }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (error) { return new Response(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }); }
});
