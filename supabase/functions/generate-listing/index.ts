import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }
  try {
    const { productId, variantIds } = await req.json();
    if (!productId) {
      return new Response(JSON.stringify({ error: "Укажите товар" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: settings } = await supabase.from("settings").select("*").eq("id", 1).maybeSingle();
    if (!settings?.ai_api_key) {
      return new Response(JSON.stringify({ error: "AI ключ не настроен. Добавьте API-ключ в разделе Настройки." }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: product } = await supabase
      .from("products").select("name, description, base_price").eq("id", productId).maybeSingle();
    if (!product) {
      return new Response(JSON.stringify({ error: "Товар не найден" }), {
        status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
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

    const res = await fetch(`${settings.ai_base_url.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.ai_api_key}` },
      body: JSON.stringify({
        model: settings.ai_model,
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

    return new Response(JSON.stringify({ title, body }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || String(err) }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
