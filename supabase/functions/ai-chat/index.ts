import { createClient } from "npm:@supabase/supabase-js@2";
import { llmErrorPayload, sanitizeModel } from "../_shared/llm.ts";
import { callLlmChain, DEFAULT_BASE_URL, DEFAULT_MODEL } from "../_shared/keys.ts";

/*
 * ai-chat — приём сообщений покупателя, ответ ИИ, лиды и эскалации.
 * Режим hub (body.hub = true) — вопросы продавца во вкладке «ИИ» (чат с Z.ai):
 * тот же chatId/messages (история сохраняется), но без лидов, эскалаций и
 * изменений needs_attention (системный чат не должен зажигать бейдж «Чатов»).
 *
 * СЕКРЕТЫ (задаются в Supabase Dashboard → Edge Functions → Secrets):
 *   APP_SHARED_SECRET — общий секрет приложения (проверяется заголовок X-App-Secret)
 *   AI_API_KEY        — резервный ключ нейросети (Z.ai / другой провайдер)
 *   SITE_ORIGIN       — (необязательно) адрес сайта для строгого CORS
 *
 * Ключи ИИ: сначала активные записи таблицы ai_keys (до 10 вариантов,
 * автопереключение по priority при 1113/1302/1305/5xx), резерв — AI_API_KEY
 * из Secrets с Base URL/моделью из таблицы settings. Ключи нигде не логируются.
 *
 * Ошибки провайдера возвращаются структурированно:
 *   { error, httpStatus, providerCode, providerMessage, model, endpoint, hint, retried }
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
    // hub: true — вопрос продавца во вкладке «ИИ», а не сообщение покупателя
    const hub = body?.hub === true;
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

    // Несекретные настройки ИИ из таблицы settings (резерв для варианта из Secrets)
    const { data: settings } = await supabase
      .from("settings")
      .select("ai_base_url, ai_model, system_prompt")
      .eq("id", 1).maybeSingle();

    // Секрет AI_API_KEY читается внутри callLlmChain как РЕЗЕРВ после ключей
    // из ai_keys; активные ключи несут собственные base_url/model.
    const fallbackBaseUrl = settings?.ai_base_url?.trim() || DEFAULT_BASE_URL;
    const fallbackModel = sanitizeModel(settings?.ai_model?.trim() || "") || DEFAULT_MODEL;

    let productBlock = "";
    if (!hub && chat.product_id) {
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

    let knowledgeBlock = "";
    if (!hub) {
      const { data: knowledge } = await supabase
        .from("knowledge_items")
        .select("question, answer")
        .or(`product_id.is.null${chat.product_id ? `,product_id.eq.${chat.product_id}` : ""}`);
      for (const k of knowledge ?? []) {
        knowledgeBlock += `Вопрос: ${k.question}\nОтвет: ${k.answer}\n`;
      }
    }

    const { data: history } = await supabase
      .from("messages").select("role, text").eq("chat_id", chatId)
      .order("created_at", { ascending: true }).limit(50);

    const system = hub
      ? [
          "Ты — встроенный ИИ-ассистент продавца на Авито (вкладка «ИИ» приложения).",
          "Помогаешь продавцу: улучшаешь описания и заголовки, советуешь, как быстрее продать, делаешь аудит аккаунта по переданным метрикам, подбираешь стратегию продвижения, разбираешь воронку объявлений (показы → контакты).",
          "Отвечай на русском. Структурируй ответ: короткий вывод, разделы с подзаголовками, таблицы текстом (колонки через « | ») там, где это уместно.",
          "Опирайся только на данные, которые продавец передал в сообщении или которые видны в истории разговора. Если данных не хватает — честно попроси их, не выдумывай цифры.",
          settings?.system_prompt ? `Предпочитаемый стиль общения продавца: ${settings.system_prompt}` : "",
        ].filter(Boolean).join("\n")
      : [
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

    const llm = await callLlmChain(supabase, {
      fallbackBaseUrl,
      fallbackModel,
      payload: { messages: llmMessages, max_tokens: 1024, temperature: 0.5 },
    });
    const reply = llm.content;

    const { data: saved, error: saveErr } = await supabase
      .from("messages").insert({ chat_id: chatId, role: "assistant", text: reply }).select().maybeSingle();
    if (saveErr) throw new Error(saveErr.message);

    // Лиды, эскалации и needs_attention — только для диалогов с покупателями.
    // В режиме hub (чат продавца с Z.ai) их не создаём: системный чат не должен
    // зажигать бейдж «Чатов» или попадать в заявки.
    let leadCreated = false;
    let confidence: number | null = null;
    let escalated = false;
    if (!hub) {
      // Эскалация: триггер-слова (брак/возврат/жалоба/скидка…) ИЛИ низкая
      // уверенность — ответ не на что опереться (нет ни базы знаний, ни
      // данных о товаре). Тогда needs_attention=true и флаг уходит на фронт.
      const escalWords = ["брак", "жалоб", "возврат", "скидк", "дешевле", "торг"];
      const lowerMsg = message.toLowerCase();
      const triggerEsc = escalWords.some((w) => lowerMsg.includes(w));
      const noGrounding = !knowledgeBlock.trim() && !productBlock.trim();
      escalated = triggerEsc || noGrounding;
      confidence = triggerEsc ? 0.4 : noGrounding ? 0.5 : 0.9;

      if (escalated) {
        await supabase.from("messages").update({ confidence }).eq("id", saved?.id);
        await supabase.from("chats").update({ needs_attention: true }).eq("id", chatId);
      } else {
        // Ответ отправлен — диалог больше не «требует ответа»:
        // бейдж непрочитанных в нижней навигации погаснет сам.
        await supabase.from("chats").update({ needs_attention: false }).eq("id", chatId);
      }

      // Simple lead heuristic: buyer expressed buying intent on a recent message
      const lower = message.toLowerCase();
      const intentWords = ["куплю", "беру", "хочу купить", "оформ", "заказ", "хочу заказать", "согласна", "согласен", "давайте", "беру все", "оплач", "адрес", "телефон", "свяжитесь", "перезвон"];
      const isIntent = intentWords.some((w) => lower.includes(w));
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
    }

    await supabase.from("chats").update({ updated_at: new Date().toISOString() }).eq("id", chatId);

    return jsonResponse({ reply, messageId: saved?.id, leadCreated, confidence, escalated });
  } catch (err) {
    const { status, body: payload } = llmErrorPayload(err);
    return jsonResponse(payload, status);
  }
});
