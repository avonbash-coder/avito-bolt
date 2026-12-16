import { createClient } from "npm:@supabase/supabase-js@2";
import { corsPreflight, resolveCors } from "../_shared/cors.ts";

/*
 * avito-sync — импорт чатов и сообщений из мессенджера Авито в базу.
 *
 * СЕКРЕТЫ: APP_SHARED_SECRET, AVITO_CLIENT_ID, AVITO_CLIENT_SECRET,
 *          AVITO_USER_ID (необязателен — user id определяется автоматически
 *          через /core/v1/accounts/self, секрет остаётся запасным),
 *          SITE_ORIGIN (необязателен).
 *
 * CORS: общий _shared/cors.ts (фикс 403 из APK) — preflight OPTIONS
 * обрабатывается самой первой строкой (до проверки X-App-Secret),
 * WebView-origin приложения (https://localhost, capacitor://localhost)
 * разрешены всегда, при незаданном SITE_ORIGIN действует fallback «*».
 *
 * Что нового по сравнению со старой версией:
 *   - AVITO_USER_ID больше не обязателен: функция сама определяет профиль
 *     кабинета через /core/v1/accounts/self (как avito-api);
 *   - в created_at сообщения пишется реальное время Авито — порядок в диалоге
 *     и список чатов показывают настоящие даты, а не время импорта;
 *   - флаг «требует ответа» (needs_attention) ставится только если на последнее
 *     сообщение покупателя ещё нет ответа — ни на Авито, ни в помощнике.
 *     Раньде флаг загорался навсегда, если ответ отправлен из приложения;
 *   - при HTTP 429 (лимит запросов) один автоповтор через 1.5 сек.
 */

function jsonResponse(payload: unknown, status = 200, cors: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status, headers: { ...cors, "Content-Type": "application/json", "Vary": "Origin" },
  });
}

function accessError(req: Request): string | null {
  const expected = Deno.env.get("APP_SHARED_SECRET");
  if (!expected) return "APP_SHARED_SECRET не задан в Supabase Secrets. Добавьте его: Edge Functions → Secrets.";
  const provided = req.headers.get("x-app-secret");
  if (provided !== expected) return "Доступ запрещён: неверный X-App-Secret.";
  return null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

/** Время Авито (unix, секунды или миллисекунды) → ISO строка; null если некорректно. */
function avitoCreatedToIso(created?: number): string | null {
  if (typeof created !== "number" || created <= 0) return null;
  const ms = created < 10_000_000_000 ? created * 1000 : created; // секунды → миллисекунды
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** GET к Авито с одним автоповтором при HTTP 429 (лимит ~25 запросов/мин на метод). */
async function avitoGet(token: string, url: string): Promise<{ ok: boolean; status: number; data: unknown }> {
  const call = () => fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  let res = await call();
  if (res.status === 429) {
    await sleep(1500);
    res = await call();
  }
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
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
  if (!res.ok) {
    const raw = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`Авито не приняло ключи кабинета (HTTP ${res.status}). Проверьте в Supabase Secrets: AVITO_CLIENT_ID и AVITO_CLIENT_SECRET скопированы точно, без лишних пробелов.${raw ? ` Текст Авито: ${raw}` : ""}`);
  }
  const data = await res.json();
  if (!data?.access_token) throw new Error("Авито не вернуло access_token — ключи не приняты.");
  return data.access_token as string;
}

/** User id кабинета: сначала профиль ключей /core/v1/accounts/self, потом запасной секрет. */
async function resolveUserId(token: string, fallbackSecret: string): Promise<number> {
  const self = await avitoGet(token, "https://api.avito.ru/core/v1/accounts/self");
  if (self.ok && self.data) {
    const id = Number((self.data as { id?: number | string }).id);
    if (Number.isFinite(id) && id > 0) return id;
  }
  const fb = Number(fallbackSecret);
  if (Number.isFinite(fb) && fb > 0) return fb;
  throw new Error("Не удалось определить user id кабинета Авито. Функция определяет его сама через /core/v1/accounts/self; если ошибка повторяется — задайте AVITO_USER_ID в Supabase Secrets (номер профиля из личного кабинета Авито).");
}

Deno.serve(async (req: Request) => {
  // Preflight — САМОЕ ПЕРВОЕ, до проверки секрета и любых других проверок (фикс 403 из APK).
  if (req.method === "OPTIONS") return corsPreflight(req);
  const cors = resolveCors(req);
  if (!cors.ok) return cors.response;
  const corsHeaders = cors.ok ? cors.headers : {};

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401, corsHeaders);

  try {
    const body = await req.json().catch(() => ({}));
    const chatIdFilter: string | undefined = body?.chatId;

    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const clientId = (Deno.env.get("AVITO_CLIENT_ID") ?? "").trim();
    const clientSecret = (Deno.env.get("AVITO_CLIENT_SECRET") ?? "").trim();
    const fallbackUserId = (Deno.env.get("AVITO_USER_ID") ?? "").trim();

    if (!clientId || !clientSecret) {
      return jsonResponse({ error: "Секреты Авито не заданы: добавьте AVITO_CLIENT_ID и AVITO_CLIENT_SECRET в Supabase Secrets." }, 400, corsHeaders);
    }

    const token = await getAccessToken(clientId, clientSecret);
    const avitoUserId = await resolveUserId(token, fallbackUserId);

    let chats: AvitoChat[] = [];
    if (chatIdFilter) {
      chats = [{ id: chatIdFilter }];
    } else {
      const res = await avitoGet(token, `https://api.avito.ru/messenger/v2/accounts/${avitoUserId}/chats?unread_only=false&limit=50`);
      if (!res.ok) throw new Error(`Авито не отдало список чатов (HTTP ${res.status}). Проверьте, что ключи выпущены на тот кабинет, где идут переписки, и тариф аккаунта допускает мессенджер API.`);
      chats = ((res.data as { chats?: AvitoChat[] })?.chats ?? []);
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

      const msgRes = await avitoGet(
        token,
        `https://api.avito.ru/messenger/v3/accounts/${avitoUserId}/chats/${encodeURIComponent(avitoChatId)}/messages/?limit=50`,
      );
      if (!msgRes.ok) continue; // skip chat on error but keep syncing others
      const messages: AvitoMessage[] = ((msgRes.data as { messages?: AvitoMessage[] })?.messages ?? []);

      for (const m of messages) {
        const text = extractText(m.content).trim();
        if (!text) continue;
        const role = m.direction === "out" ? "assistant" : "buyer";
        // Реальное время Авито — порядок в диалоге и «требует ответа» честные
        const createdAt = avitoCreatedToIso(m.created) ?? new Date().toISOString();
        // Дедупликация: такое же сообщение (тот же текст) уже в базе этого чата
        const { data: existing } = await supabase
          .from("messages")
          .select("id")
          .eq("chat_id", localChat.id)
          .eq("role", role)
          .eq("text", text)
          .limit(1);
        if (existing && existing.length) continue;
        const { error: insErr } = await supabase.from("messages").insert({
          chat_id: localChat.id,
          role,
          text,
          created_at: createdAt,
        });
        if (!insErr) importedMessages++;
      }

      // «Требует ответа»: последнее входящее сообщение без ответа — ни на
      // Авито, ни в помощнике. Ответ продавца/ИИ ПОЗЖЕ сообщения покупателя
      // гасит флаг (раньше он залипал навсегда, если отвечали из приложения).
      const withText = messages.filter((m) => extractText(m.content).trim());
      const lastMsg = withText.length
        ? withText.reduce((a, b) => ((b.created ?? 0) >= (a.created ?? 0) ? b : a))
        : null;
      let needsAttention: boolean | null = null;
      if (lastMsg) {
        if (lastMsg.direction === "out") {
          needsAttention = false;
        } else {
          // Локальная строка последнего сообщения покупателя (самая свежая с таким текстом)
          const { data: lastBuyerRow } = await supabase
            .from("messages").select("created_at")
            .eq("chat_id", localChat.id)
            .eq("role", "buyer")
            .eq("text", extractText(lastMsg.content).trim())
            .order("created_at", { ascending: false })
            .limit(1);
          const buyerAt = lastBuyerRow?.[0]?.created_at;
          if (buyerAt) {
            // Есть ли ответ (продавца или ИИ) ПОЗЖЕ сообщения покупателя?
            const { data: answered } = await supabase
              .from("messages").select("id")
              .eq("chat_id", localChat.id)
              .in("role", ["assistant", "seller"])
              .gt("created_at", buyerAt)
              .limit(1);
            needsAttention = !(answered && answered.length);
          } else {
            needsAttention = true; // строку не нашли — лучше перестраховаться
          }
        }
      }

      // update timestamp (и флаг внимания, если он определён)
      await supabase.from("chats").update({
        updated_at: new Date().toISOString(),
        ...(needsAttention !== null ? { needs_attention: needsAttention } : {}),
      }).eq("id", localChat.id);
    }

    return jsonResponse({ importedChats, importedMessages }, 200, corsHeaders);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500, corsHeaders);
  }
});
