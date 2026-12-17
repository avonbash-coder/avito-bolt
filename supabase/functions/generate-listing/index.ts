import { createClient } from "npm:@supabase/supabase-js@2";
import { llmErrorPayload, sanitizeModel } from "../_shared/llm.ts";
import { callLlmChain, DEFAULT_BASE_URL, DEFAULT_MODEL } from "../_shared/keys.ts";
import { corsPreflight, resolveCors } from "../_shared/cors.ts";

/*
 * generate-listing — составление продающего объявления по данным товара.
 * СЕКРЕТЫ: APP_SHARED_SECRET, AI_API_KEY (резерв), SITE_ORIGIN (необязательно).
 * Ключи ИИ: сначала активные записи ai_keys (до 10 вариантов, автопереключение
 * при 1113/1302/1305/5xx), резерв — AI_API_KEY из Secrets с Base URL/моделью
 * из settings.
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
    const productId = body?.productId;
    const variantIds = body?.variantIds;
    if (!productId) {
      return jsonResponse({ error: "Укажите товар" }, 400, corsHeaders);
    }

    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const { data: settings } = await supabase
      .from("settings").select("ai_base_url, ai_model").eq("id", 1).maybeSingle();
    // Резерв для варианта из Secrets; активные ключи ai_keys несут свои base_url/model.
    const fallbackBaseUrl = settings?.ai_base_url?.trim() || DEFAULT_BASE_URL;
    const fallbackModel = sanitizeModel(settings?.ai_model?.trim() || "") || DEFAULT_MODEL;

    const { data: product } = await supabase
      .from("products").select("name, description, base_price").eq("id", productId).maybeSingle();
    if (!product) {
      return jsonResponse({ error: "Товар не найден" }, 404, corsHeaders);
    }

    let query = supabase.from("product_variants").select("size, color, quantity, price").eq("product_id", productId);
    if (Array.isArray(variantIds) && variantIds.length) {
      query = query.in("id", variantIds);
    }
    const { data: variants } = await query;

    let variantText = "";
    for (const v of variants ?? []) {
      variantText += `- размер ${v.size || "—"}, цвет ${v.color || "—"}, в наличии ${v.quantity} шт, цена ${v.price ?? product.base_price} руб\n`;
    }

    const llm = await callLlmChain(supabase, {
      fallbackBaseUrl,
      fallbackModel,
      payload: {
        max_tokens: 1200,
        temperature: 0.8,
        messages: [
          {
            role: "system",
            content: `Ты — копирайтер объявлений на Авито. Пиши на русском языке. Составь продающее персональное объявление по данным товара. Формат: заголовок (до 50 символов), затем текст объявления с абзацами: описание товара, доступные варианты (размер/цвет/количество), цена и условия, призыв к действию. Тон дружелюбный, честный, без обещаний, которых нет в данных. Верни ТОЛЬКО объявление в формате:\nЗаголовок: ...\n\n<текст объявления>`,
          },
          {
            role: "user",
            content: `Товар: ${product.name}\nБазовая цена: ${product.base_price} руб\nОписание: ${product.description || "нет"}\nДоступные варианты:\n${variantText || "нет данных"}`,
          },
        ],
      },
    });
    const content = llm.content;

    let title = product.name;
    let listingBody = content;
    const m = content.match(/Заголовок:\s*(.+)/i);
    if (m) {
      title = m[1].trim();
      listingBody = content.slice(content.indexOf(m[0]) + m[0].length).trim();
    }

    return jsonResponse({ title, body: listingBody }, 200, corsHeaders);
  } catch (err) {
    const { status, body: payload } = llmErrorPayload(err);
    return jsonResponse(payload, status, corsHeaders);
  }
});
