import { createClient } from "npm:@supabase/supabase-js@2";

/*
 * ai-chat — приём сообщений покупателя, ответ ИИ, лиды и эскалации.
 *
 * СЕКРЕТЫ (задаются в Supabase Dashboard → Edge Functions → Secrets):
 *   APP_SHARED_SECRET — общий секрет приложения (проверяется заголовок X-App-Secret)
 *   AI_API_KEY        — ключ нейросети (Z.ai / другой провайдер)
 *   SITE_ORIGIN       — (необязательно) адрес сайта для строгого CORS
 *
 * Несекретные настройки (base_url, модель, системный промпт) читаются из
 * таблицы settings через service_role. Ключи нигде не логируются.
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

/** Проверка общего секрета приложения. Возвращает текст ошибки или null. */
function accessError(req: Request): string | null {
  const expected = Deno.env.get("APP_SHARED_SECRET");
  if (!expected) return "APP_SHARED_SECRET не задан в Supabase Secrets. Добавьте его: Edge Functions → Secrets.";
  const provided = req.headers.get("x-app-secret");
  if (provided !== expected) return "Доступ запрещён: неверный X-App-Secret.";
  return null;
}

type Msg = { role: "system" | "user" | "assistant"; content: string };

async function callLLM(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: Msg[],
): Promise<string> {
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, messages, max_tokens: 1024, temperature: 0.5 }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`LLM error ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("LLM вернул пустой ответ");
  }
  return content.trim();
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401);

  try {
    const body = await req.json().catch(() => null);
    const chatId = body?.chatId;
    const message = body?.message;
    if (!chatId || typeof message !== "string" || !message.trim()) {
      return jsonResponse({ error: "Нужны chatId и message" }, 400);
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // Save buyer message
    const { error: msgErr } = await supabase.from("messages").insert({
      chat_id: chatId, role: "buyer", text: message.trim(),
    });
    if (msgErr) throw new Error(msgErr.message);

    // Load chat
    const { data: chat, error: chatErr } = await supabase
      .from("chats").select("id, product_id, buyer_name, status").eq("id", chatId).maybeSingle();
    if (chatErr) throw new Error(chatErr.message);
    if (!chat) return jsonResponse({ error: "Чат не найден" }, 404);

    // Несекретные настройки ИИ из таблицы settings
    const { data: settings } = await supabase
      .from("settings")
      .select("ai_base_url, ai_model, system_prompt")
      .eq("id", 1).maybeSingle();

    // Секретный ключ — только из Secrets, никогда из базы
    const apiKey = Deno.env.get("AI_API_KEY") ?? "";
    if (!apiKey) {
      return jsonResponse({ error: "AI_API_KEY не задан в Supabase Secrets (Edge Functions → Secrets)." }, 400);
    }
    const baseUrl = settings?.ai_base_url?.trim() || "https://api.z.ai/api/paas/v4";
    const model = settings?.ai_model?.trim() || "glm-4.6";

    let productBlock = "";
    if (chat.product_id) {
      const { data: product } = await supabase
        .from("products").select("name, description, base_price").eq("id", chat.product_id).maybeSingle();
      if (product) {
        productBlock += `Товар: ${product.name}. Цена: ${product.base_price} руб. Описание: ${product.description}\n`;
        const { data: variants } = await supabase
          .from("product_variants").select("size, color, quantity, price")
          .eq("product_id", chat.product_id).order("size");
        if (variants?.length) {
          productBlock += "В наличии (размер / цвет / количество / цена):\n";
          for (const v of variants) {
            productBlock += `- ${v.size || "—"} / ${v.color || "—"} / ${v.quantity} шт / ${v.price ?? product.base_price} руб\n`;
          }
        }
      }
    }

    const { data: knowledge } = await supabase
      .from("knowledge_items")
      .select("question, answer")
      .or(`product_id.is.null${chat.product_id ? `,product_id.eq.${chat.product_id}` : ""}`);
    let knowledgeBlock = "";
    for (const k of knowledge ?? []) {
      knowledgeBlock += `Вопрос: ${k.question}\nОтвет: ${k.answer}\n`;
    }

    const { data: history } = await supabase
      .from("messages").select("role, text").eq("chat_id", chatId)
      .order("created_at", { ascending: true }).limit(50);

    const system = [
      settings?.system_prompt || undefined,
      productBlock && `Данные о товаре:\n${productBlock}`,
      knowledgeBlock && `База знаний:\n${knowledgeBlock}`,
      `Покупатель: ${chat.buyer_name}.`,
      "Правило: когда покупатель подтвердил желание купить, вежливо попроси его назвать удобный способ связи (телефон или переписка здесь), поблагодари и сообщи, что заявка передана продавцу. Не выдумывай характеристики, которых нет в данных.",
    ].filter(Boolean).join("\n\n");

    const llmMessages: Msg[] = [
      { role: "system", content: system },
      ...(history ?? []).slice(-20).map((m: { role: string; text: string }) => ({
        role: m.role === "seller" ? "assistant" : m.role === "assistant" ? "assistant" : "user",
        content: m.text,
      })),
    ];

    const reply = await callLLM(baseUrl, apiKey, model, llmMessages);

    const { data: saved, error: saveErr } = await supabase
      .from("messages").insert({ chat_id: chatId, role: "assistant", text: reply }).select().maybeSingle();
    if (saveErr) throw new Error(saveErr.message);

    const escalWords = ["брак", "жалоба", "возврат", "скидк", "дешевле", "торг"];
    const lowerMsg = message.toLowerCase();
    const escalated = escalWords.some((w) => lowerMsg.includes(w));
    const confidence = escalated ? 0.4 : 0.9;

    if (escalated) {
      await supabase.from("messages").update({ confidence }).eq("id", saved?.id);
      await supabase.from("chats").update({ needs_attention: true }).eq("id", chatId);
    }

    await supabase.from("chats").update({ updated_at: new Date().toISOString() }).eq("id", chatId);

    // Simple lead heuristic: buyer expressed buying intent on a recent message
    const lower = message.toLowerCase();
    const intentWords = ["куплю", "беру", "хочу купить", "оформ", "заказ", "хочу заказать", "согласна", "согласен", "давайте", "беру все", "оплач", "адрес", "телефон", "свяжитесь", "перезвон"];
    const isIntent = intentWords.some((w) => lower.includes(w));
    let leadCreated = false;
    if (isIntent && chat.status === "active") {
      const { data: existingLead } = await supabase
        .from("leads").select("id").eq("chat_id", chatId).maybeSingle();
      if (!existingLead) {
        await supabase.from("leads").insert({
          chat_id: chatId,
          product_id: chat.product_id,
          buyer_name: chat.buyer_name,
          summary: `Запрос покупателя: «${message.trim()}». Ответ помощника: «${reply}»`,
          variant_info: "",
        });
        await supabase.from("chats").update({ status: "lead" }).eq("id", chatId);
        leadCreated = true;
      }
    }

    return jsonResponse({ reply, messageId: saved?.id, leadCreated, confidence });
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
