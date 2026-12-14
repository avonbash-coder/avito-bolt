import { createClient } from "npm:@supabase/supabase-js@2";
import { callLlm, llmErrorPayload, sanitizeModel } from "../_shared/llm.ts";

/*
 * ai-tools — сервисные ИИ-задачи (фото, тексты, заголовки, разбор объявления,
 * а также task=ping для проверки связи с ИИ из «Настроек»).
 * СЕКРЕТЫ: APP_SHARED_SECRET, AI_API_KEY, SITE_ORIGIN (необязательно).
 * Несекретные настройки (base_url, модель, стиль ответа) — из таблицы settings.
 *
 * Ошибки провайдера возвращаются структурированно:
 *   { error, httpStatus, providerCode, providerMessage, model, endpoint, hint, retried }
 * Ключ AI_API_KEY не логируется и не возвращается.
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

const prompts: Record<string, string> = {
  photoAdvice: "Ты эксперт по фото товаров для Авито. Дай практичные рекомендации по фону, свету, ракурсам, количеству фото и порядку кадров.",
  uniquify: "Ты копирайтер Авито. Перепиши текст живо и уникально, сохрани все факты, размеры, цвета, цену и материал.",
  headlines: "Ты SEO-специалист Авито. Предложи 10 заголовков до 50 символов, используя популярные поисковые фразы.",
  analyzeListing: "Ты эксперт по продажам на Авито. Разбери объявление: сильные стороны, слабые места, что исправить, оценка из 10.",
  reviewForBuyer: "Ты помогаешь продавцу Авито написать отзыв о покупателе. Напиши готовый текст отзыва: 3–5 предложений, тепло и по делу — поблагодари покупателя за покупку и быструю связь, упомяни товар или номер заказа и мягко попроси оставить ответный отзыв. Без клише, без рекламы и без лишних вопросов.",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401);

  try {
    const body = await req.json().catch(() => null);
    const task = body?.task;
    const params = body?.params;
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const apiKey = Deno.env.get("AI_API_KEY") ?? "";
    if (!apiKey) return jsonResponse({ error: "AI_API_KEY не задан в Supabase Secrets (Edge Functions → Secrets)." }, 400);

    const { data: settings } = await supabase
      .from("settings").select("ai_base_url, ai_model, reply_style, system_prompt").eq("id", 1).maybeSingle();
    const baseUrl = settings?.ai_base_url?.trim() || "https://api.z.ai/api/paas/v4";
    const model = sanitizeModel(settings?.ai_model?.trim() || "") || "glm-4.7-flash";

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
      const result = await callLlm({
        baseUrl,
        apiKey,
        model,
        payload: { max_tokens: 8, messages: [{ role: "user", content: "ping" }] },
        // проверочный запрос: 2 попытки (один автоповтор при 1302/1305)
        attempts: 2,
        timeoutMs: 30_000,
      });
      return jsonResponse({ result: "ok", model: result.model, endpoint: result.endpoint });
    }

    if (typeof task !== "string" || !prompts[task]) return jsonResponse({ error: "Неизвестная задача ИИ" }, 400);

    const userText = Object.entries((params ?? {}) as Record<string, unknown>).map(([key, value]) => `${key}: ${String(value)}`).join("\n");
    const storeContext = task === "reviewForBuyer" && settings?.system_prompt?.trim()
      ? ` Контекст магазина (общая инструкция продавца): ${settings.system_prompt.trim()}`
      : "";
    const result = await callLlm({
      baseUrl,
      apiKey,
      model,
      payload: {
        temperature: 0.75,
        max_tokens: 1400,
        messages: [
          { role: "system", content: `${prompts[task]} Отвечай на русском. ${settings?.reply_style ? `Стиль продавца: ${settings.reply_style}` : ""}${storeContext}` },
          { role: "user", content: userText },
        ],
      },
    });
    return jsonResponse({ result: result.content });
  } catch (error) {
    const { status, body: payload } = llmErrorPayload(error);
    return jsonResponse(payload, status);
  }
});
