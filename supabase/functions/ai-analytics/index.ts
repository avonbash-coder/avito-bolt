import { createClient } from "npm:@supabase/supabase-js@2";
import { llmErrorPayload, sanitizeModel } from "../_shared/llm.ts";
import { callLlmChain, DEFAULT_BASE_URL, DEFAULT_MODEL } from "../_shared/keys.ts";
import { corsPreflight, resolveCors } from "../_shared/cors.ts";

/*
 * ai-analytics — ответы ИИ на вопросы по аналитике/продажам.
 * СЕКРЕТЫ: APP_SHARED_SECRET, AI_API_KEY (резерв), SITE_ORIGIN (необязательно).
 * Ключи ИИ: сначала активные записи ai_keys (до 10 вариантов, автопереключение
 * при 1113/1302/1305/5xx), резерв — AI_API_KEY из Secrets с Base URL/моделью
 * из settings. Ключ нигде не логируется и не возвращается клиенту.
 *
 * CORS: общий _shared/cors.ts (фикс 403 из APK) — preflight OPTIONS
 * обрабатывается самой первой строкой (до проверки X-App-Secret),
 * WebView-origin приложения (https://localhost, capacitor://localhost)
 * разрешены всегда, при незаданном SITE_ORIGIN действует fallback «*».
 *
 * Ошибки провайдера возвращаются структурированно:
 *   { error, httpStatus, providerCode, providerMessage, model, endpoint, hint, retried }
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
    const question = body?.question;
    const mode = body?.mode;
    if (typeof question !== "string" || !question.trim()) {
      return jsonResponse({ error: "Задайте вопрос" }, 400, corsHeaders);
    }

    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: settings } = await supabase
      .from("settings").select("ai_base_url, ai_model").eq("id", 1).maybeSingle();

    // Резерв для варианта из Secrets; активные ключи ai_keys несут свои base_url/model.
    const fallbackBaseUrl = settings?.ai_base_url?.trim() || DEFAULT_BASE_URL;
    const fallbackModel = sanitizeModel(settings?.ai_model?.trim() || "") || DEFAULT_MODEL;

    const isAnalytics = mode === "analytics";
    const system = isAnalytics
      ? `Ты — аналитик маркетплейса Авито. Отвечай на русском языке. Ты помогаешь продавцу решить, какие товары сейчас актуально продавать. Отвечай структурированно: короткий вывод, потом список категорий/товаров с оценкой спроса (высокий/средний/низкий) и кратким объяснением, потом практические советы. Если данных Авито в реальном времени у тебя нет, опирайся на общие сезонные закономерности и честно скажи, что это оценка.`
      : `Ты — помощник продавца на Авито. Отвечай на русском языке, кратко и по делу.`;

    const llm = await callLlmChain(supabase, {
      fallbackBaseUrl,
      fallbackModel,
      payload: {
        messages: [
          { role: "system", content: system },
          { role: "user", content: question },
        ],
        max_tokens: 1500,
        temperature: 0.7,
      },
    });

    return jsonResponse({ answer: llm.content }, 200, corsHeaders);
  } catch (err) {
    const { status, body: payload } = llmErrorPayload(err);
    return jsonResponse(payload, status, corsHeaders);
  }
});
