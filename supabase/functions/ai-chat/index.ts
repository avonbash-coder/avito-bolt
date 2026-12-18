import { createClient } from "npm:@supabase/supabase-js@2";
import { llmErrorPayload, sanitizeModel } from "../_shared/llm.ts";
import { callLlmChain, DEFAULT_BASE_URL, DEFAULT_MODEL } from "../_shared/keys.ts";
import { corsPreflight, resolveCors } from "../_shared/cors.ts";
import { checkReplySafety, replySafetyReason } from "../_shared/guardrails.ts";
import { aiDailyTokenLimit, aiTokenQuota, inQuietHours, quietHoursRetryAfterSec, waitForMessageSlot } from "../_shared/rate-limit.ts";
import { getAvitoToken, getAvitoUserId, sendAvitoMessage } from "../_shared/avito.ts";

/*
 * ai-chat — приём сообщений покупателя, ответ ИИ, лиды и эскалации.
 * Режим hub (body.hub = true) — вопросы продавца во вкладке «ИИ» (чат с Z.ai):
 * тот же chatId/messages (история сохраняется), но без лидов, эскалаций,
 * валидации и отправки в Авито.
 *
 * СЕКРЕТЫ (задаются в Supabase Dashboard → Edge Functions → Secrets):
 *   APP_SHARED_SECRET — общий секрет приложения (проверяется заголовок X-App-Secret)
 *   AI_API_KEY        — резервный ключ нейросети (Z.ai / другой провайдер)
 *   SITE_ORIGIN       — адрес сайта для строгого CORS (этап 1)
 *   AVITO_CLIENT_ID / AVITO_CLIENT_SECRET / AVITO_USER_ID — основной кабинет
 *                      Авито: из него avito-sync тянет чаты, сюда же уходит
 *                      отправка ответов ИИ (avito_chat_id совместим).
 *
 * ЭТАП 1:
 *   - POST { action: "autopilot", enabled?: boolean } — тумблер автопилота
 *     (settings.autopilot_enabled): отправлять ли ответы ИИ покупателям в
 *     Авито автоматически. Без enabled — вернуть текущее значение (6.3).
 *   - Квота токенов ИИ в день (rpc_ai_token_quota, оценка: символы/4),
 *     исчерпана → HTTP 429 (6.3).
 *   - Пост-валидация ответа ИИ (6.2):
 *       • стоп-слова, контакты/ссылки, неподтверждённые цифры — ответ
 *         НЕ отправляется и НЕ сохраняется; needs_attention = true,
 *         confidence = 0.4, отвечает продавец;
 *       • метка уверенности: 0.4/0.5 — требуется ответ продавца, 0.9 —
 *         проверено, можно отправлять.
 *   - Реальная отправка в Авито (/messenger/v1) с записью avito_message_id,
 *     status='sent', дедупликацией, лимитами 5/мин + джиттер 8–25 с и
 *     тихими часами 01:00–08:00 (6.1/6.3). В тихие часы ИИ не генерирует
 *     и не сохраняет ответ; утром синхронизация попробует снова.
 *
 * Ошибки провайдера возвращаются структурированно:
 *   { error, httpStatus, providerCode, providerMessage, model, endpoint, hint, retried }
 */

/** Безопасный ответ при необоснованных цифрах: цифры убираем из отправки (6.2). */
const SAFE_LATER_REPLY = "Спасибо за вопрос! Уточню детали у продавца и вернусь с ответом чуть позже в этом же чате.";

/** Стоп-слова в ответе ИИ: обещания, которые продавец не разрешал (6.2). */
const REPLY_STOPWORDS = ["скидк", "гаранти", "возврат", "обмен", "купон", "промокод", "бонус", "торг"];

type Headers = Record<string, string>;

function jsonResponse(payload: unknown, status = 200, cors: Headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Vary": "Origin" },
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

/** Что стало с ответом ИИ после валидации и попытки отправки. */
type SendStatus =
  | "sent"          // ушло покупателю в Авито (avito_message_id записан)
  | "local"         // тестовый чат без привязки к Авито — только в базу
  | "blocked"       // ИИ не уверен или автопилот выключен — ответьте вручную
  | "quiet_hours"   // тихие часы 01:00–08:00 — утром синхронизация попробует снова
  | "rate_limited"  // лимит 5/мин или интервал 8–25 с — ответьте вручную
  | "failed"        // Авито не приняло сообщение — ответьте вручную
  | "skipped";      // режим hub (чат продавца с Z.ai)

/* ============ Пост-валидация ответа ИИ (пункт 6.2) ============ */

/** Все числа текста: десятичные «1,5»/«1.5», целые и «1 500» (склеенное 1500). */
function extractNumbers(text: string): Set<number> {
  const out = new Set<number>();
  if (!text) return out;
  const unified = text.replace(/(\d),(\d)/g, "$1.$2");
  for (const m of unified.matchAll(/(\d{1,3}) (\d{3})\b/g)) {
    out.add(Number(m[1]) * 1000 + Number(m[2]));
  }
  for (const m of unified.matchAll(/\d+(?:\.\d+)?/g)) {
    out.add(Number(m[0]));
  }
  return out;
}

/**
 * Числа ответа, которых нет в данных (товар, варианты, база знаний,
 * переписка). Пара «1 500» считается обоснованной, если обосновано
 * склеенное 1500 — тогда её части тоже не считаются выдумкой.
 */
function ungroundedNumbers(reply: string, allowed: Set<number>): number[] {
  const allowedPlus = new Set(allowed);
  const unified = reply.replace(/(\d),(\d)/g, "$1.$2");
  for (const m of unified.matchAll(/(\d{1,3}) (\d{3})\b/g)) {
    const glued = Number(m[1]) * 1000 + Number(m[2]);
    if (allowedPlus.has(glued)) {
      allowedPlus.add(Number(m[1]));
      allowedPlus.add(Number(m[2]));
    }
  }
  const bad: number[] = [];
  const seen = new Set<number>();
  for (const m of unified.matchAll(/\d+(?:\.\d+)?/g)) {
    const n = Number(m[0]);
    if (seen.has(n)) continue;
    seen.add(n);
    if (!allowedPlus.has(n)) bad.push(n);
  }
  return bad;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return corsPreflight(req);
  const cors = resolveCors(req);
  if (!cors.ok) return cors.response;
  const corsHeaders = cors.ok ? cors.headers : {};

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401, corsHeaders);

  try {
    const body = await req.json().catch(() => null);
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // ============ Тумблер автопилота (пункт 6.3) ============
    // POST { action: "autopilot" } → текущее значение;
    // POST { action: "autopilot", enabled: boolean } → записать и вернуть.
    if (body?.action === "autopilot") {
      const enabled = typeof body.enabled === "boolean" ? body.enabled : null;
      if (enabled === null) {
        const { data } = await supabase
          .from("settings").select("autopilot_enabled").eq("id", 1).maybeSingle();
        return jsonResponse({ autopilot: data?.autopilot_enabled ?? true }, 200, corsHeaders);
      }
      const { data, error } = await supabase
        .from("settings").update({ autopilot_enabled: enabled }).eq("id", 1)
        .select("autopilot_enabled").maybeSingle();
      if (error) {
        return jsonResponse({
          error: `Не удалось сохранить автопилот: примените SQL-миграцию 20261216100000_stage1_safety.sql (${error.message}).`,
        }, 500, corsHeaders);
      }
      return jsonResponse({ autopilot: data?.autopilot_enabled ?? enabled }, 200, corsHeaders);
    }

    const chatId = body?.chatId;
    const message = body?.message;
    // hub: true — вопрос продавца во вкладке «ИИ», а не сообщение покупателя
    const hub = body?.hub === true;
    const test = body?.test === true;
    // avito-sync уже импортировал входящее — не вставляем его повторно.
    const skipBuyerInsert = body?.skipBuyerInsert === true;
    if (!chatId || typeof message !== "string" || !message.trim()) {
      return jsonResponse({ error: "Нужны chatId и message" }, 400, corsHeaders);
    }

    const { data: testChat } = await supabase
      .from("chats").select("avito_chat_id").eq("id", chatId).maybeSingle();
    if (test && testChat?.avito_chat_id) {
      return jsonResponse({
        error: "Тестовый режим недоступен для чата, привязанного к Авито. Создайте локальный чат без avito_chat_id.",
      }, 409, corsHeaders);
    }

    // Save buyer message
    if (!skipBuyerInsert) {
      const { error: msgErr } = await supabase.from("messages").insert({
        chat_id: chatId, role: "buyer", text: message.trim(), is_test: test,
      });
      if (msgErr) throw new Error(msgErr.message);
    }

    // Load chat
    const { data: chat, error: chatErr } = await supabase
      .from("chats").select("id, product_id, buyer_name, status, avito_chat_id").eq("id", chatId).maybeSingle();
    if (chatErr) throw new Error(chatErr.message);
    if (!chat) return jsonResponse({ error: "Чат не найден" }, 404, corsHeaders);

    // Тихие часы: не генерируем и не сохраняем черновик. Утром синхронизация
    // повторит попытку, если покупатель всё ещё без ответа.
    if (!hub && chat.avito_chat_id && inQuietHours()) {
      await supabase.from("chats").update({ needs_attention: true, updated_at: new Date().toISOString() }).eq("id", chatId);
      return jsonResponse({
        reply: "",
        messageId: null,
        leadCreated: false,
        confidence: null,
        escalated: false,
        sent: false,
        sendStatus: "quiet_hours",
        needsAttention: true,
        sendError: "Тихие часы (01:00–08:00): ИИ не отвечает. Ответьте утром.",
      }, 200, corsHeaders);
    }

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
          "Отвечай на русском. Структурируй ответ: короткий вывод, разделы с подсказками, таблицы текстом (колонки через « | ») там, где это уместно.",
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

    const historyRows = (history ?? []) as Array<{ role: string; text: string }>;
    const lastHistory = historyRows[historyRows.length - 1];
    const historyHasMessage = lastHistory?.role === "buyer" && lastHistory.text === message.trim();
    const llmMessages: Msg[] = [
      { role: "system", content: system },
      ...historyRows.slice(-20).map((m): Msg => ({
        role: m.role === "seller" || m.role === "assistant" ? "assistant" : "user",
        content: m.text,
      })),
      // avito-sync мог не вставить входящее (ошибка БД) — не теряем его из промпта.
      ...(skipBuyerInsert && !historyHasMessage ? [{ role: "user" as const, content: message.trim() }] : []),
    ];

    // ============ Дневная квота токенов ИИ (пункт 6.3) ============
    // Проверяется ДО генерации: без квоты не тратим ни один токен.
    const promptChars = JSON.stringify(llmMessages).length;
    const estimateTokens = Math.ceil(promptChars / 4) + 400; // + запас на ответ
    const quota = await aiTokenQuota(supabase, estimateTokens, false);
    if (!quota.allowed) {
      return jsonResponse({
        error: `Дневная квота токенов ИИ исчерпана (использовано ${quota.used ?? 0} из ${aiDailyTokenLimit()}). Квота — скользящая, восстановится в течение 24 часов. Сообщение покупателя сохранено, ответ будет после снятия лимита.`,
        httpStatus: 429,
        tokenQuota: true,
        hint: "Квота защищает от неконтролируемого расхода ключей. Управляйте ею через переменную AI_DAILY_TOKEN_LIMIT в Supabase Secrets.",
      }, 429, corsHeaders);
    }

    const llm = await callLlmChain(supabase, {
      fallbackBaseUrl,
      fallbackModel,
      payload: { messages: llmMessages, max_tokens: 1024, temperature: 0.5 },
    });
    const reply = llm.content;

    // Фактический расход (оценка символы/4) — записываем в квоту.
    await aiTokenQuota(supabase, Math.ceil((promptChars + reply.length) / 4), true)
      .catch(() => undefined);

    /* ============ Пост-валидация ответа (пункт 6.2) ============ */
    let replyText = reply;
    let verdict: "ok" | "numbers" | "stopword" | "contact" = "ok";
    let contactReason: string | null = null;
    if (!hub) {
      const safety = checkReplySafety(reply);
      const lowerReply = reply.toLowerCase();
      const stopwordHit = REPLY_STOPWORDS.some((w) => lowerReply.includes(w));
      if (!safety.safe) {
        verdict = "contact"; // телефон/email/ссылка/мессенджер — не отправляем
        contactReason = replySafetyReason(safety);
      } else if (stopwordHit) {
        verdict = "stopword"; // обещание, которое продавец не разрешал — не отправляем
      } else {
        // Числа/цены/сроки могут приходить ТОЛЬКО из базы: товар, варианты,
        // база знаний и уже состоявшаяся переписка (это тоже строки базы).
        const allowedNumbers = extractNumbers(
          [productBlock, knowledgeBlock, message, ...(history ?? []).map((m: { text: string }) => m.text)].join("\n"),
        );
        const bad = ungroundedNumbers(reply, allowedNumbers);
        if (bad.length) {
          verdict = "numbers"; // выдуманная цифра — покупателю уходит безопасный текст
          replyText = SAFE_LATER_REPLY;
        }
      }
    }

    // ============ Сохранение ответа + отправка (пункты 6.1/6.3) ============
    async function insertAssistantRow(fields: {
      status: string;
      confidence: number | null;
      avitoMessageId?: string | null;
      sendError?: string | null;
    }): Promise<string | null> {
      const { data: saved, error: saveErr } = await supabase
        .from("messages").insert({
          chat_id: chatId,
          role: "assistant",
          text: replyText,
          status: fields.status,
          confidence: fields.confidence,
          send_error: fields.sendError ? fields.sendError.slice(0, 500) : null,
          is_test: test,
          ...(fields.avitoMessageId ? { avito_message_id: fields.avitoMessageId } : {}),
        }).select("id").maybeSingle();
      if (saveErr) {
        // 23505 — дедупликация по avito_message_id: сообщение уже записано.
        if ((saveErr as { code?: string }).code === "23505" && fields.avitoMessageId) {
          const { data: existing } = await supabase
            .from("messages").select("id").eq("chat_id", chatId).eq("avito_message_id", fields.avitoMessageId).maybeSingle();
          return existing?.id ?? null;
        }
        throw new Error(saveErr.message);
      }
      return saved?.id ?? null;
    }

    // Лиды, эскалации, отправка и needs_attention — только для диалогов
    // с покупателями. В режиме hub их не создаём.
    let leadCreated = false;
    let confidence: number | null = null;
    let escalated = false;
    let sendStatus: SendStatus = "skipped";
    let sent = false;
    let avitoMessageId: string | null = null;
    let responseStatus = 200;
    let sendError: string | null = null;
    let rateRetryAfterSec: number | null = null;
    let needsAttention: boolean | null = null;

    if (!hub) {
      // Эскалация по словам покупателя — как раньше.
      const escalWords = ["брак", "жалоб", "возврат", "скидк", "дешевле", "торг"];
      const lowerMsg = message.toLowerCase();
      const triggerEsc = escalWords.some((w) => lowerMsg.includes(w));
      const noGrounding = !knowledgeBlock.trim() && !productBlock.trim();

      // Уверенность (пункт 6.2): 0.4 — правка продавца обязательна,
      // 0.5 — ответу не на что опереться, 0.9 — проверено и отправлено.
      confidence = verdict !== "ok" ? 0.4 : triggerEsc ? 0.4 : noGrounding ? 0.5 : 0.9;
      escalated = triggerEsc || noGrounding || verdict !== "ok";
      needsAttention = escalated;

      let messageId: string | null = null;
      let aiHandled = false;

      if (!chat.avito_chat_id) {
        // Локальный тестовый чат: ответ только в базу, в Авито не идёт.
        sendStatus = "local";
        const localError = verdict === "contact"
          ? contactReason
          : verdict === "stopword"
            ? "Ответ ИИ содержал обещание (скидка/гарантия/возврат…), которое вы не разрешали. Отправка остановлена: ответьте вручную."
            : null;
        messageId = await insertAssistantRow({ status: "sent", confidence, sendError: localError });
        needsAttention = escalated; // как раньше: бейдж только при эскалации
      } else if (escalated) {
        // ИИ не уверен: один черновик для продавца, без отправки.
        sendStatus = "blocked";
        sendError = verdict === "contact"
          ? (contactReason ?? "ИИ предложил контакт или ссылку. Ответьте вручную.")
          : verdict === "stopword"
            ? "ИИ предложил обещание (скидка/гарантия/возврат). Ответьте вручную."
            : verdict === "numbers"
              ? "ИИ использовал неподтверждённые цифры. Ответьте вручную."
              : "ИИ не уверен в ответе. Ответьте вручную.";
        needsAttention = true;
        aiHandled = true;
        await supabase.from("messages").delete().eq("chat_id", chatId).eq("status", "draft");
        messageId = await insertAssistantRow({ status: "draft", confidence, sendError });
      } else {
        // Автопилот: выключен → черновик; тихие часы → не отправляем.
        const { data: autopilotRow } = await supabase
          .from("settings").select("autopilot_enabled").eq("id", 1).maybeSingle();
        const autopilot = autopilotRow?.autopilot_enabled ?? true;

        if (!autopilot) {
          sendStatus = "blocked";
          sendError = "Автопилот выключен: ответ не отправлен. Ответьте вручную.";
          needsAttention = true;
          aiHandled = true;
          await supabase.from("messages").delete().eq("chat_id", chatId).eq("status", "draft");
          messageId = await insertAssistantRow({ status: "draft", confidence, sendError });
        } else if (inQuietHours()) {
          sendStatus = "quiet_hours";
          sendError = "Тихие часы (01:00–08:00): ответ не отправлен. Ответьте утром.";
          needsAttention = true;
          // aiHandled остаётся false: утром синхронизация попробует снова.
        } else {
          // Лимит ИИ: 5/мин + интервал 8–25 с (джиттер). Ждём до 15 с
          // (вместе с генерацией ответа экономим лимит времени функции), иначе не отправляем.
          const slot = await waitForMessageSlot(supabase, 15_000, "ai");
          if (!slot.ok) {
            sendStatus = "rate_limited";
            rateRetryAfterSec = slot.decision.retryAfterSec ?? Math.ceil((slot.decision.waitMs ?? 60_000) / 1000);
            sendError = slot.decision.reason === "rate_limit"
              ? "Лимит ответов ИИ (5 в минуту) исчерпан: ответ не отправлен. Ответьте вручную."
              : "Пауза между ответами ИИ (8–25 с) ещё не прошла: ответ не отправлен. Ответьте вручную.";
            responseStatus = 429;
            needsAttention = true;
            aiHandled = true;
            await supabase.from("messages").delete().eq("chat_id", chatId).eq("status", "draft");
            messageId = await insertAssistantRow({ status: "draft", confidence, sendError });
          } else {
            try {
              const avitoToken = await getAvitoToken();
              const userId = await getAvitoUserId(avitoToken);
              const sendResult = await sendAvitoMessage(avitoToken, userId, chat.avito_chat_id, replyText);
              avitoMessageId = sendResult.avitoMessageId;
              sendStatus = "sent";
              sent = true;
              messageId = await insertAssistantRow({
                status: "sent",
                confidence,
                avitoMessageId: avitoMessageId ?? null,
              });
              await supabase.from("messages").delete().eq("chat_id", chatId).eq("status", "draft");
              aiHandled = true;
              needsAttention = false;
            } catch (e) {
              const err = e as { httpStatus?: number; providerBody?: string; providerMessage?: string };
              const avitoStatus = err?.httpStatus;
              const errorText = (err?.providerBody || err?.providerMessage || (e instanceof Error ? e.message : "ошибка отправки")).slice(0, 500);
              const isBadRequest = avitoStatus === 400;
              sendStatus = "failed";
              sendError = isBadRequest
                ? `Авито вернуло 400: ${errorText}. Ответ не отправлен. Ответьте вручную.`
                : `Ответ ИИ не ушёл в Авито: ${e instanceof Error ? e.message : "ошибка отправки"}. Ответ не отправлен. Ответьте вручную.`;
              console.error("[ai-chat] Avito send failed", {
                httpStatus: avitoStatus ?? null,
                error: errorText,
              });
              needsAttention = true;
              escalated = true;
              aiHandled = true;
              await supabase.from("messages").delete().eq("chat_id", chatId).eq("status", "draft");
              try {
                messageId = await insertAssistantRow({ status: "draft", confidence, sendError: errorText });
              } catch (saveError) {
                console.error("[ai-chat] failed to save draft", {
                  message: saveError instanceof Error ? saveError.message : String(saveError),
                });
              }
            }
          }
        }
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
            summary: `Запрос покупателя: «${message.trim()}». Ответ помощника: «${replyText}»`,
            variant_info: "",
          });
          await supabase.from("chats").update({ status: "lead" }).eq("id", chatId);
          leadCreated = true;
        }
      }

      // Итоговое состояние чата: бейдж «требует ответа» честный, время обновляется.
      await supabase.from("chats").update({
        ...(needsAttention !== null ? { needs_attention: needsAttention } : {}),
        ...(aiHandled ? { ai_handled_at: new Date().toISOString() } : {}),
        updated_at: new Date().toISOString(),
      }).eq("id", chatId);
      return jsonResponse({
        ...(responseStatus === 429 && sendError ? { error: sendError, httpStatus: 429 } : {}),
        reply: replyText,
        replyOriginal: verdict === "numbers" ? reply : undefined,
        messageId,
        leadCreated,
        confidence,
        escalated,
        sendStatus,
        ...(sendStatus === "quiet_hours" ? { retry_after_s: quietHoursRetryAfterSec() } : {}),
        ...(sendStatus === "rate_limited" && rateRetryAfterSec ? { retry_after_s: rateRetryAfterSec } : {}),
        sent,
        avitoMessageId,
        ...(sendError ? { sendError } : {}),
      }, responseStatus, corsHeaders);
    }

    // hub: черновик без валидации и отправки, как раньше.
    const { data: saved, error: saveErr } = await supabase
      .from("messages").insert({ chat_id: chatId, role: "assistant", text: reply }).select().maybeSingle();
    if (saveErr) throw new Error(saveErr.message);

    await supabase.from("chats").update({ updated_at: new Date().toISOString() }).eq("id", chatId);

    return jsonResponse({
      reply,
      messageId: saved?.id,
      leadCreated: false,
      confidence: null,
      escalated: false,
      sendStatus: "skipped" as SendStatus,
      sent: false,
    }, 200, corsHeaders);
  } catch (err) {
    const { status, body: payload } = llmErrorPayload(err);
    return jsonResponse(payload, status, corsHeaders);
  }
});
