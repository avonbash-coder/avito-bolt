import { createClient } from "npm:@supabase/supabase-js@2";

/*
 * settings-api — НОВАЯ функция.
 *
 * Таблица settings закрыта от anon (RLS + REVOKE), поэтому браузер больше
 * не может читать/писать её напрямую. Эта функция — единственный «окошко»
 * к настройкам, и работает она через service_role.
 *
 *   action: "get"    → вернуть несекретные настройки
 *   action: "update" → обновить ТОЛЬКО поля из белого списка
 *
 * СЕКРЕТЫ: APP_SHARED_SECRET, SITE_ORIGIN (необязательно).
 * Секретных значений функция не принимает и не возвращает — в белом списке
 * только несекретные поля. Всё остальное молча отбрасывается.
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

const SETTINGS_COLUMNS = "id, ai_provider, ai_base_url, ai_model, system_prompt, reply_style, lead_notification_text, created_at";

// Белый список: только несекретные настройки, которые можно менять из приложения
const EDITABLE_FIELDS = new Set([
  "ai_provider",
  "ai_base_url",
  "ai_model",
  "system_prompt",
  "reply_style",
  "lead_notification_text",
]);

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401);

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const body = await req.json().catch(() => ({}));
    const action = body?.action;

    if (action === "get") {
      const { data, error } = await supabase
        .from("settings").select(SETTINGS_COLUMNS).eq("id", 1).maybeSingle();
      if (error) throw new Error(error.message);
      return jsonResponse({ settings: data });
    }

    if (action === "update") {
      const patchIn = (body?.patch ?? {}) as Record<string, unknown>;
      const patch: Record<string, string> = {};
      for (const [key, value] of Object.entries(patchIn)) {
        if (EDITABLE_FIELDS.has(key) && typeof value === "string") {
          patch[key] = value;
        }
        // всё, что не в белом списке (например, попытка записать ai_api_key),
        // молча игнорируется — записать секрет через эту функцию невозможно
      }
      if (!Object.keys(patch).length) {
        throw new Error("Нет допустимых полей для обновления (разрешены: ai_provider, ai_base_url, ai_model, system_prompt, reply_style, lead_notification_text).");
      }
      const { data, error } = await supabase
        .from("settings").update(patch).eq("id", 1).select(SETTINGS_COLUMNS).maybeSingle();
      if (error) throw new Error(error.message);
      return jsonResponse({ settings: data });
    }

    throw new Error("Неизвестное действие. Используйте action: \"get\" или \"update\".");
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
