import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

/*
Syncs chats and messages from the Avito messenger API using the seller's
client credentials. Accepts a POST with optional { chatId } to fetch messages
for one chat only. Uses settings.avito_client_id / avito_client_secret /
avito_user_id stored in the settings table.
*/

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
  try {
    const body = await req.json().catch(() => ({}));
    const chatIdFilter: string | undefined = body?.chatId;

    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: settings } = await supabase.from("settings").select("*").eq("id", 1).maybeSingle();
    if (!settings?.avito_client_id || !settings?.avito_client_secret) {
      return new Response(JSON.stringify({ error: "Ключи Авито не настроены. Заполните их в разделе Настройки." }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const token = await getAccessToken(settings.avito_client_id, settings.avito_client_secret);
    const authHeaders = { Authorization: `Bearer ${token}` };

    let chats: AvitoChat[] = [];
    if (chatIdFilter) {
      chats = [{ id: chatIdFilter }];
    } else {
      const res = await fetch("https://api.avito.ru/messenger/v2/accounts/" + settings.avito_user_id + "/chats?unread_only=false&limit=25", {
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
        `https://api.avito.ru/messenger/v3/accounts/${settings.avito_user_id}/chats/${avitoChatId}/messages/?limit=50`,
        { headers: authHeaders },
      );
      if (!msgRes.ok) continue; // skip chat on error but keep syncing others
      const msgData = await msgRes.json();
      const messages: AvitoMessage[] = msgData?.messages ?? [];

      for (const m of messages) {
        const text = extractText(m.content).trim();
        if (!text) continue;
        // dedupe by chat + role + text + rough time (no unique index on external id)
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

      // update timestamp
      await supabase.from("chats").update({ updated_at: new Date().toISOString() }).eq("id", localChat.id);
    }

    return new Response(JSON.stringify({ importedChats, importedMessages }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || String(err) }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
