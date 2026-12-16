import { createClient } from "npm:@supabase/supabase-js@2";
import { corsPreflight, resolveCors } from "../_shared/cors.ts";

/*
 * settings-api — единственное «окошко» к таблице settings.
 *
 * Таблица settings закрыта от anon (RLS + REVOKE), поэтому браузер не может
 * читать/писать её напрямую. Функция работает через service_role.
 *
 *   action: "get"    → вернуть несекретные настройки
 *   action: "update" → обновить ТОЛЬКО поля из белого списка
 *
 * Коды ответов (все ответы — JSON):
 *   200 — успех;
 *   400 — неверный запрос (битый JSON, неизвестное action, нечего сохранять);
 *   401 — не задан или неверный APP_SHARED_SECRET (заголовок X-App-Secret);
 *   500 — ошибка на сервере. Если таблицы ещё не созданы (SQL не выполнен),
 *         в тексте ошибки будет понятная подсказка.
 *
 * СЕКРЕТЫ: APP_SHARED_SECRET, SITE_ORIGIN (необязательно).
 * Секретных значений функция не принимает и не возвращает — в белом списке
 * только несекретные поля. Всё остальное молча отбрасывается.
 *
 * CORS: общий _shared/cors.ts (фикс 403 из APK) — preflight OPTIONS
 * обрабатывается самой первой строкой (до проверки X-App-Secret),
 * WebView-origin приложения (https://localhost, capacitor://localhost)
 * разрешены всегда, при незаданном SITE_ORIGIN действует fallback «*».
 */

function jsonResponse(payload: unknown, status = 200, cors: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status, headers: { ...cors, "Content-Type": "application/json", "Vary": "Origin" },
  });
}

/** Проверка общего секрета приложения. Возвращает текст ошибки или null. */
function accessError(req: Request): string | null {
  const expected = Deno.env.get("APP_SHARED_SECRET");
  if (!expected) return "APP_SHARED_SECRET не задан в Supabase Secrets. Добавьте его: Edge Functions → Secrets.";
  const provided = req.headers.get("x-app-secret");
  if (provided !== expected) return "Доступ запрещён: неверный X-App-Secret. Проверьте, что VITE_APP_SHARED_SECRET в .env совпадает с APP_SHARED_SECRET в Secrets.";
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

/** Человекопонятный текст ошибки базы (с подсказкой, если таблицы не созданы). */
function dbErrorText(message: string, code?: string): string {
  if (code === "PGRST205" || /does not exist|schema cache/i.test(message)) {
    return "Таблицы базы ещё не созданы. Откройте Supabase → SQL Editor, выполните SQL-файл с таблицами (shag-1-tablicy-supabase.sql) и повторите. Детали: " + message;
  }
  return message || "Неизвестная ошибка базы данных";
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
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ error: "Ожидается JSON-тело запроса с action: \"get\" или \"update\"." }, 400, corsHeaders);
    }
    const action = (body as Record<string, unknown>).action;

    if (action === "get") {
      const { data, error } = await supabase
        .from("settings").select(SETTINGS_COLUMNS).eq("id", 1).maybeSingle();
      if (error) return jsonResponse({ error: dbErrorText(error.message ?? "", error.code) }, 500, corsHeaders);
      if (!data) {
        return jsonResponse({ settings: null, hint: "Строка настроек не найдена: выполните SQL-файл с таблицами (там создаётся строка настроек id=1)." }, 200, corsHeaders);
      }
      return jsonResponse({ settings: data }, 200, corsHeaders);
    }

    if (action === "update") {
      const patchIn = ((body as Record<string, unknown>).patch ?? {}) as Record<string, unknown>;
      const patch: Record<string, string> = {};
      for (const [key, value] of Object.entries(patchIn)) {
        if (EDITABLE_FIELDS.has(key) && typeof value === "string") {
          patch[key] = value;
        }
        // всё, что не в белом списке (например, попытка записать ai_api_key),
        // молча игнорируется — записать секрет через эту функцию невозможно
      }
      if (!Object.keys(patch).length) {
        return jsonResponse({ error: "Нет допустимых полей для обновления (разрешены: ai_provider, ai_base_url, ai_model, system_prompt, reply_style, lead_notification_text)." }, 400, corsHeaders);
      }
      const { data, error } = await supabase
        .from("settings").update(patch).eq("id", 1).select(SETTINGS_COLUMNS).maybeSingle();
      if (error) return jsonResponse({ error: dbErrorText(error.message ?? "", error.code) }, 500, corsHeaders);
      return jsonResponse({ settings: data }, 200, corsHeaders);
    }

    return jsonResponse({ error: "Неизвестное действие. Используйте action: \"get\" или \"update\"." }, 400, corsHeaders);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500, corsHeaders);
  }
});
