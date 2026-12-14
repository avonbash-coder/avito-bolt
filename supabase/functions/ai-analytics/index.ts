import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

async function callLLM(baseUrl: string, apiKey: string, model: string, messages: { role: string; content: string }[]): Promise<string> {
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages, max_tokens: 1500, temperature: 0.7 }),
  });
  if (!res.ok) throw new Error(`LLM error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("LLM вернул пустой ответ");
  return content.trim();
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }
  try {
    const { question, mode } = await req.json();
    if (typeof question !== "string" || !question.trim()) {
      return new Response(JSON.stringify({ error: "Задайте вопрос" }), {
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

    const isAnalytics = mode === "analytics";
    const system = isAnalytics
      ? `Ты — аналитик маркетплейса Авито. Отвечай на русском языке. Ты помогаешь продавцу решить, какие товары сейчас актуально продавать. Отвечай структурированно: короткий вывод, потом список категорий/товаров с оценкой спроса (высокий/средний/низкий) и кратким объяснением, потом практические советы. Если данных Авито в реальном времени у тебя нет, опирайся на общие сезонные закономерности и честно скажи, что это оценка.`
      : `Ты — помощник продавца на Авито. Отвечай на русском языке, кратко и по делу.`;

    const answer = await callLLM(
      settings.ai_base_url, settings.ai_api_key, settings.ai_model,
      [
        { role: "system", content: system },
        { role: "user", content: question },
      ],
    );

    return new Response(JSON.stringify({ answer }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || String(err) }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
