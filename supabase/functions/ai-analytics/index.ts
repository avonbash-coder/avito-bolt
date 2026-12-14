import { createClient } from "npm:@supabase/supabase-js@2";

/*
 * ai-analytics — ответы ИИ на вопросы по аналитике/продажам.
 * СЕКРЕТЫ: APP_SHARED_SECRET, AI_API_KEY, SITE_ORIGIN (необязательно).
 * Несекретные настройки ИИ (base_url, модель) читаются из settings через
 * service_role. Ключ нигде не логируется и не возвращается клиенту.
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

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401);

  try {
    const body = await req.json().catch(() => null);
    const question = body?.question;
    const mode = body?.mode;
    if (typeof question !== "string" || !question.trim()) {
      return jsonResponse({ error: "Задайте вопрос" }, 400);
    }

    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: settings } = await supabase
      .from("settings").select("ai_base_url, ai_model").eq("id", 1).maybeSingle();

    const apiKey = Deno.env.get("AI_API_KEY") ?? "";
    if (!apiKey) {
      return jsonResponse({ error: "AI_API_KEY не задан в Supabase Secrets (Edge Functions → Secrets)." }, 400);
    }
    const baseUrl = settings?.ai_base_url?.trim() || "https://api.z.ai/api/paas/v4";
    const model = settings?.ai_model?.trim() || "glm-4.6";

    const isAnalytics = mode === "analytics";
    const system = isAnalytics
      ? `Ты — аналитик маркетплейса Авито. Отвечай на русском языке. Ты помогаешь продавцу решить, какие товары сейчас актуально продавать. Отвечай структурированно: короткий вывод, потом список категорий/товаров с оценкой спроса (высокий/средний/низкий) и кратким объяснением, потом практические советы. Если данных Авито в реальном времени у тебя нет, опирайся на общие сезонные закономерности и честно скажи, что это оценка.`
      : `Ты — помощник продавца на Авито. Отвечай на русском языке, кратко и по делу.`;

    const answer = await callLLM(
      baseUrl, apiKey, model,
      [
        { role: "system", content: system },
        { role: "user", content: question },
      ],
    );

    return jsonResponse({ answer });
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
