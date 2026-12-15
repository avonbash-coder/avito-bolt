import { createClient } from "npm:@supabase/supabase-js@2";

/*
 * avito-sync — импорт чатов и сообщений из мессенджера Авито в базу.
 *
 * СЕКРЕТЫ: APP_SHARED_SECRET, AVITO_CLIENT_ID, AVITO_CLIENT_SECRET,
 *          AVITO_USER_ID, SITE_ORIGIN (необязательно).
 * Раньше ключи читались из таблицы settings — теперь только из Secrets.
 * Значения секретов не логируются.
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

type AvitoMessage = {
  id: string;
  chat_id: string;
  user_id: string;
  direction: "in" | "out";
  content?: { text?: string | { payload?: string } };
  created?: number;
};

type AvitoChat = {
  id: string;
  users?: number[];
  context?: { type: string; value?: { title?: string; ItemId?: string } };
};

function extractText(content?: AvitoMessage["content"]): string {
  const t = content?.text;
  if (typeof t === "string") return t;
  if (t && typeof t === "object") return t.payload || "";
  return "";
}

async function getAccessToken(clientId: string, clientSecret: string): Promise<string> {
  const res = await fetch("https://api.avito.ru/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  if (!res.ok) throw new Error(`Avito token error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  if (!data.access_token) throw new Error("Avito не вернул access_token");
  return data.access_token;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401);

  try {
    const body = await req.json().catch(() => ({}));
    const chatIdFilter: string | undefined = body?.chatId;

    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const clientId = (Deno.env.get("AVITO_CLIENT_ID") ?? "").trim();
    const clientSecret = (Deno.env.get("AVITO_CLIENT_SECRET") ?? "").trim();
    const avitoUserId = (Deno.env.get("AVITO_USER_ID") ?? "").trim();

    if (!clientId || !clientSecret || !avitoUserId) {
      return jsonResponse({ error: "Секреты Авито не заданы: добавьте AVITO_CLIENT_ID, AVITO_CLIENT_SECRET и AVITO_USER_ID в Supabase Secrets." }, 400);
    }

    const token = await getAccessToken(clientId, clientSecret);
    const authHeaders = { Authorization: `Bearer ${token}` };

    let chats: AvitoChat[] = [];
    if (chatIdFilter) {
      chats = [{ id: chatIdFilter }];
    } else {
      const res = await fetch("https://api.avito.ru/messenger/v2/accounts/" + avitoUserId + "/chats?unread_only=false&limit=25", {
        headers: authHeaders,
      });
      if (!res.ok) throw new Error(`Avito chats error ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const data = await res.json();
      chats = data?.chats ?? [];
    }

    let importedChats = 0;
    let importedMessages = 0;

    for (const chat of chats) {
      const avitoChatId = chat.id;
      // find or create local chat
      let { data: localChat } = await supabase
        .from("chats").select("id").eq("avito_chat_id", avitoChatId).maybeSingle();
      if (!localChat) {
        let buyerName = "Покупатель с Авито";
        if (chat.context?.type === "item" && chat.context.value?.title) {
          buyerName = chat.context.value.title;
        }
        const { data: created, error } = await supabase
          .from("chats")
          .insert({ buyer_name: buyerName, avito_chat_id: avitoChatId })
          .select("id")
          .maybeSingle();
        if (error) throw new Error(error.message);
        localChat = created;
        importedChats++;
      }

      // fetch messages
      const msgRes = await fetch(
        `https://api.avito.ru/messenger/v3/accounts/${avitoUserId}/chats/${avitoChatId}/messages/?limit=50`,
        { headers: authHeaders },
      );
      if (!msgRes.ok) continue; // skip chat on error but keep syncing others
      const msgData = await msgRes.json();
      const messages: AvitoMessage[] = msgData?.messages ?? [];

      for (const m of messages) {
        const text = extractText(m.content).trim();
        if (!text) continue;
        // dedupe by chat + role + text (no unique index on external id)
        const { data: existing } = await supabase
          .from("messages")
          .select("id")
          .eq("chat_id", localChat.id)
          .eq("role", m.direction === "out" ? "assistant" : "buyer")
          .eq("text", text)
          .limit(1);
        if (existing && existing.length) continue;
        const { error: insErr } = await supabase.from("messages").insert({
          chat_id: localChat.id,
          role: m.direction === "out" ? "assistant" : "buyer",
          text,
        });
        if (!insErr) importedMessages++;
      }

      // Флаг «требует ответа»: по последнему сообщению из Авито.
      // Если покупателю ещё не ответили — бейдж в навигации загорится,
      // если последнее сообщение от продавца — ответ дан, гасим.
      const withText = messages.filter((m) => extractText(m.content).trim());
      const lastMsg = withText.length
        ? withText.reduce((a, b) => ((b.created ?? 0) >= (a.created ?? 0) ? b : a))
        : null;

      // update timestamp
      await supabase.from("chats").update({
        updated_at: new Date().toISOString(),
        ...(lastMsg ? { needs_attention: lastMsg.direction === "in" } : {}),
      }).eq("id", localChat.id);
    }

    return jsonResponse({ importedChats, importedMessages });
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
