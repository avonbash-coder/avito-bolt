import { createClient } from "npm:@supabase/supabase-js@2";

/*
 * generate-listing — составление продающего объявления по данным товара.
 * СЕКРЕТЫ: APP_SHARED_SECRET, AI_API_KEY, SITE_ORIGIN (необязательно).
 * Несекретные настройки ИИ (base_url, модель) — из таблицы settings.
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

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401);

  try {
    const body = await req.json().catch(() => null);
    const productId = body?.productId;
    const variantIds = body?.variantIds;
    if (!productId) {
      return jsonResponse({ error: "Укажите товар" }, 400);
    }

    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const apiKey = Deno.env.get("AI_API_KEY") ?? "";
    if (!apiKey) {
      return jsonResponse({ error: "AI_API_KEY не задан в Supabase Secrets (Edge Functions → Secrets)." }, 400);
    }

    const { data: settings } = await supabase
      .from("settings").select("ai_base_url, ai_model").eq("id", 1).maybeSingle();
    const baseUrl = settings?.ai_base_url?.trim() || "https://api.z.ai/api/paas/v4";
    const model = settings?.ai_model?.trim() || "glm-4.6";

    const { data: product } = await supabase
      .from("products").select("name, description, base_price").eq("id", productId).maybeSingle();
    if (!product) {
      return jsonResponse({ error: "Товар не найден" }, 404);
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

    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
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
      }),
    });
    if (!res.ok) throw new Error(`LLM error ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) throw new Error("LLM вернул пустой ответ");

    let title = product.name;
    let body = content.trim();
    const m = content.match(/Заголовок:\s*(.+)/i);
    if (m) {
      title = m[1].trim();
      body = content.slice(content.indexOf(m[0]) + m[0].length).trim();
    }

    return jsonResponse({ title, body });
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
