import { createClient } from "npm:@supabase/supabase-js@2";
import { llmErrorPayload, sanitizeModel } from "../_shared/llm.ts";
import { callLlmChain, DEFAULT_BASE_URL, DEFAULT_MODEL } from "../_shared/keys.ts";
import { corsPreflight, resolveCors } from "../_shared/cors.ts";

/*
 * ai-tools — сервисные ИИ-задачи (фото, тексты, заголовки, разбор объявления,
 * task=ping для проверки связи из «Настроек» и task=saveKnowledge — обучение
 * ИИ из чата. СЕКРЕТЫ: APP_SHARED_SECRET, AI_API_KEY (резерв), SITE_ORIGIN.
 *
 * CORS: общий _shared/cors.ts (фикс 403 из APK) — preflight OPTIONS
 * обрабатывается самой первой строкой (до проверки X-App-Secret),
 * WebView-origin приложения (https://localhost, capacitor://localhost)
 * разрешены всегда, при незаданном SITE_ORIGIN действует fallback «*».
 *
 * «Уникализация фото» (task=photoAdvice) умеет СМОТРЕТЬ на фото: фронтенд
 * сжимает выбранную в галерее телефона картинку до ≤1024px и передаёт
 * data:image/... в params.image. Для Z.ai запрос с фото автоматически
 * идёт на зрительную модель glm-4.5v (текстовые модели фото не видят,
 * зрительная платная — копейки за анализ). Другие провайдеры (OpenRouter
 * и т.д.) получают фото со своей моделью-кандидатом.
 *
 * Ключи ИИ: сначала активный ключ из таблицы ai_keys (до 10 вариантов,
 * автопереключение при 1113/1302/1305/5xx), резерв — AI_API_KEY из Secrets
 * с Base URL/моделью из таблицы settings.
 *
 * Ошибки провайдера возвращаются структурированно:
 *   { error, httpStatus, providerCode, providerMessage, model, endpoint, hint, retried }
 * Ни один api_key не логируется и не возвращается.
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

const prompts: Record<string, string> = {
  photoAdvice: "Ты эксперт по фото товаров для Авито. Дай практичные рекомендации по фону, свету, ракурсам, количеству фото и порядку кадров.",
  uniquify: "Ты копирайтер Авито. Перепиши текст живо и уникально, сохрани все факты, размеры, цвета, цену и материал.",
  headlines: "Ты SEO-специалист Авито. Предложи 10 заголовков до 50 символов, используя популярные поисковые фразы.",
  analyzeListing: "Ты эксперт по продажам на Авито. Разбери объявление: сильные стороны, слабые места, что исправить, оценка из 10.",
  reviewForBuyer: "Ты помогаешь продавцу Авито написать отзыв о покупателе. Напиши готовый текст отзыва: 3–5 предложений, тепло и по делу — поблагодари покупателя за покупку и быструю связь, упомяни товар или номер заказа и мягко попроси оставить ответный отзыв. Без клише, без рекламы и без лишних вопросов.",
};

/** Зрительная модель Z.ai для анализа фото (текстовые модели фото не видят). */
const VISION_MODEL_ZAI = "glm-4.5v";

Deno.serve(async (req: Request) => {
  // Preflight — САМОЕ ПЕРВОЕ, до проверки секрета и любых других проверок (фикс 403 из APK).
  if (req.method === "OPTIONS") return corsPreflight(req);
  const cors = resolveCors(req);
  if (!cors.ok) return cors.response;
  const corsHeaders = cors.ok ? cors.headers : {};

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401, corsHeaders);

  try {
    const body = await req.json().catch(() => null);
    const task = body?.task;
    const params = body?.params;
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const { data: settings } = await supabase
      .from("settings").select("ai_base_url, ai_model, reply_style, system_prompt").eq("id", 1).maybeSingle();
    // Резервные Base URL/модель для варианта из Secrets: активные ключи из ai_keys
    // несут собственные base_url/model. Секрет AI_API_KEY читается внутри callLlmChain.
    const fallbackBaseUrl = settings?.ai_base_url?.trim() || DEFAULT_BASE_URL;
    const fallbackModel = sanitizeModel(settings?.ai_model?.trim() || "") || DEFAULT_MODEL;

    // Для отзывов: подтягиваем шаблоны продавца (reply_templates) как образцы тона.
    if (task === "reviewForBuyer" && params && typeof params === "object") {
      const { data: templates } = await supabase
        .from("reply_templates").select("title, body").order("created_at").limit(10);
      if (templates?.length) {
        (params as Record<string, unknown>).templates = templates
          .map((t) => `${t.title}: ${t.body}`).join(" | ");
      }
    }

    if (task === "ping") {
      const result = await callLlmChain(supabase, {
        fallbackBaseUrl,
        fallbackModel,
        payload: { max_tokens: 8, messages: [{ role: "user", content: "ping" }] },
        // проверочный запрос: 2 попытки на вариант (один автоповтор при 1302/1305)
        attempts: 2,
        timeoutMs: 30_000,
      });
      return jsonResponse({
        result: "ok",
        model: result.model,
        endpoint: result.endpoint,
        keyTitle: result.used.title,
        keySource: result.used.source,
      }, 200, corsHeaders);
    }

    // Обучение ИИ из чата (карточка «✨ Обучить ИИ этому ответу?» в «Чатах»):
    // сохраняем question (вопрос покупателя) + answer (ручной ответ продавца)
    // в knowledge_items с source='chat'. Товар берём из чата на сервере.
    if (task === "saveKnowledge") {
      const question = String(body?.question ?? "").trim().slice(0, 2000);
      const answer = String(body?.answer ?? "").trim().slice(0, 8000);
      const chatId = body?.chatId ? String(body.chatId) : "";
      if (!question || !answer) {
        return jsonResponse({ error: "Для обучения нужны question (вопрос покупателя) и answer (ответ продавца)" }, 400, corsHeaders);
      }
      let productId: string | null = null;
      if (chatId) {
        const { data: chat, error: chatError } = await supabase
          .from("chats").select("id, product_id").eq("id", chatId).maybeSingle();
        if (chatError || !chat) return jsonResponse({ error: "Чат не найден — обновите страницу и попробуйте ещё раз" }, 404, corsHeaders);
        productId = chat.product_id ?? null;
      }
      let inserted: { id: string } | null = null;
      const { data, error } = await supabase
        .from("knowledge_items")
        .insert({ product_id: productId, question, answer, source: "chat" })
        .select("id").maybeSingle();
      if (error) {
        // Колонки source ещё нет (миграция 20261215130000 не применена) —
        // повторяем вставку без source, как раньше.
        const { data: fallback, error: fallbackError } = await supabase
          .from("knowledge_items")
          .insert({ product_id: productId, question, answer })
          .select("id").maybeSingle();
        if (fallbackError) throw new Error(fallbackError.message);
        inserted = fallback;
      } else {
        inserted = data;
      }
      return jsonResponse({ saved: true, id: inserted?.id ?? null, product_id: productId }, 200, corsHeaders);
    }

    if (typeof task !== "string" || !prompts[task]) return jsonResponse({ error: "Неизвестная задача ИИ" }, 400, corsHeaders);

    // Фото для «Уникализации фото»: data:image/... (телефонное фото, сжатое
    // браузером до ≤1024px). Больше 4 МБ не принимаем — это уже не фото, а баг.
    const image = task === "photoAdvice"
      && typeof params?.image === "string"
      && params.image.startsWith("data:image/")
      && params.image.length > 50
      && params.image.length < 4_000_000
        ? params.image
        : "";

    // В userText — только текстовые параметры, без самого фото (иначе в промпт
    // попал бы гигантский base64).
    const userText = Object.entries((params ?? {}) as Record<string, unknown>)
      .filter(([key]) => key !== "image")
      .map(([key, value]) => `${key}: ${String(value)}`)
      .join("\n");
    const storeContext = task === "reviewForBuyer" && settings?.system_prompt?.trim()
      ? ` Контекст магазина (общая инструкция продавца): ${settings.system_prompt.trim()}`
      : "";

    // Для фото системная инструкция расширена: модель должна разобрать
    // приложенное фото конкретно, а не давать общие советы.
    const systemPrompt = image
      ? [
          prompts[task],
          "Вам дано фото товара продавца — разберите именно его: фон, свет, ракурсы, помехи в кадре, качество и как фото выглядит на фоне конкурентов на Авито.",
          "Дайте конкретные действия: что изменить, как переснять, в каком порядке ставить фото в объявлении, и что сделать, чтобы фото выглядело уникальным и дорогим.",
          "Ответ на русском, короткими нумерованными пунктами, без воды.",
          settings?.reply_style ? `Стиль продавца: ${settings.reply_style}` : "",
        ].filter(Boolean).join(" ")
      : `${prompts[task]} Отвечай на русском. ${settings?.reply_style ? `Стиль продавца: ${settings.reply_style}` : ""}${storeContext}`;

    // Мультимодальный запрос: фото (image_url) + текст в одном сообщении.
    // Формат OpenAI-совместимый, Z.ai его поддерживает (docs.z.ai/guides/vlm).
    const userContent: unknown = image
      ? [
          { type: "image_url", image_url: { url: image } },
          { type: "text", text: userText || "Разбери это фото товара для объявления на Авито." },
        ]
      : userText;

    // На Z.ai запросы с фото идут на зрительную модель glm-4.5v: текстовые
    // модели (glm-4.7-flash и др.) картинки не видят. Другие провайдеры
    // (OpenRouter и т.д.) используют модель своего ключа как есть.
    const modelOverride = image
      ? (c: { baseUrl: string }) => (/z\.ai/i.test(c.baseUrl) ? VISION_MODEL_ZAI : undefined)
      : undefined;

    const result = await callLlmChain(supabase, {
      fallbackBaseUrl,
      fallbackModel,
      modelOverride,
      payload: {
        temperature: 0.75,
        max_tokens: image ? 1600 : 1400,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userContent },
        ],
      },
    });
    return jsonResponse({ result: result.content, model: result.model }, 200, corsHeaders);
  } catch (error) {
    const { status, body: payload } = llmErrorPayload(error);
    return jsonResponse(payload, status, corsHeaders);
  }
});
