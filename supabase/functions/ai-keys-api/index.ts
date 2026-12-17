import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { callLlm, LlmError, type CallLlmResult } from "../_shared/llm.ts";
import { AI_KEYS_LIMIT, classifyFailure, DEFAULT_MODEL, fallbackModelsFor, shouldTryNextModel } from "../_shared/keys.ts";
import { corsPreflight, resolveCors } from "../_shared/cors.ts";

/*
 * ai-keys-api — единственное «окошко» к таблице ai_keys (до 10 ключей ИИ).
 *
 * Таблица ai_keys закрыта от браузера наглухо: RLS включён, у anon и
 * authenticated нет ни прав, ни политик. Функция работает через service_role.
 *
 *   action: "list"     → все ключи БЕЗ api_key, только маска ••••1234
 *   action: "create"   → новый ключ (лимит 10; первый ключ становится активным)
 *   action: "update"   → правка названия/провайдера/Base URL/модели/priority;
 *                        api_key меняется ТОЛЬКО если передан непустой
 *   action: "activate" → сделать ключ активным (остальные гасятся)
 *   action: "delete"   → удалить ключ
 *   action: "check"    → проверочный ping этим ключом; если выбранная модель
 *                        отказала по «временной» причине (перегружена 1305,
 *                        нет баланса 1113), тот же ключ пробуют на запасных
 *                        бесплатных моделях Z.ai — чтобы честно показать,
 *                        что ключ рабочий; обновляет last_status / last_error
 *
 * СЕКРЕТЫ: APP_SHARED_SECRET, SITE_ORIGIN (необязательно).
 * api_key НИКОГДА не возвращается, не логируется и не попадает в ошибки.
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

function accessError(req: Request): string | null {
  const expected = Deno.env.get("APP_SHARED_SECRET");
  if (!expected) return "APP_SHARED_SECRET не задан в Supabase Secrets. Добавьте его: Edge Functions → Secrets.";
  const provided = req.headers.get("x-app-secret");
  if (provided !== expected) return "Доступ запрещён: неверный X-App-Secret.";
  return null;
}

// Публичный вид строки ключа: БЕЗ api_key, только метаданные.
const PUBLIC_COLUMNS = "id, title, provider, base_url, model, is_active, priority, last_status, last_error, last_checked_at, created_at";

type RowIn = Record<string, unknown>;

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Маска ключа для показа пользователю: ••••1234. */
function maskKey(apiKey: string): string {
  const trimmed = apiKey ?? "";
  return trimmed.length >= 8 ? `••••${trimmed.slice(-4)}` : "••••****";
}

/** Валидация полей ключа; возвращает ошибку или нормализованные значения. */
function validateKeyFields(body: RowIn, { requireApiKey }: { requireApiKey: boolean }): { error?: string; fields?: Record<string, string | number> } {
  const title = asText(body.title);
  const provider = asText(body.provider);
  const baseUrl = asText(body.base_url);
  const model = asText(body.model);
  const apiKey = asText(body.api_key);
  const priorityRaw = body.priority;

  if (requireApiKey && !apiKey) return { error: "Укажите API-ключ (поле «API-ключ»)." };
  if (!requireApiKey && apiKey && apiKey.length < 8) return { error: "API-ключ слишком короткий — проверьте, что скопирован целиком." };
  if (apiKey.length > 400) return { error: "API-ключ слишком длинный — проверьте, что это именно ключ." };
  if (title.length < 2 || title.length > 80) return { error: "Название: от 2 до 80 символов." };
  if (!provider) return { error: "Выберите провайдера." };
  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) return { error: "Base URL должен начинаться с http:// или https:// (например, https://api.z.ai/api/paas/v4)." };
  if (baseUrl.length > 200) return { error: "Base URL слишком длинный." };
  if (!model) return { error: "Укажите модель (например, glm-4.5-flash)." };
  if (model.length > 100) return { error: "Название модели слишком длинное." };

  let priority = 100;
  if (priorityRaw !== undefined && priorityRaw !== null && priorityRaw !== "") {
    priority = typeof priorityRaw === "number" ? Math.round(priorityRaw) : parseInt(String(priorityRaw), 10);
    if (!Number.isFinite(priority) || priority < 1 || priority > 999) {
      return { error: "Приоритет: число от 1 до 999 (меньше — выше в очереди)." };
    }
  }

  const fields: Record<string, string | number> = { title, provider, base_url: baseUrl.replace(/\/+$/, ""), model, priority };
  if (requireApiKey || apiKey) fields.api_key = apiKey;
  return { fields };
}

function dbErrorText(message: string, code?: string): string {
  if (code === "PGRST205" || /relation .* does not exist|schema cache/i.test(message)) {
    return "Таблица ai_keys ещё не создана. Откройте Supabase → SQL Editor и выполните миграцию 20261215123000_ai_keys.sql, затем повторите. Детали: " + message;
  }
  if (/не более 10/i.test(message)) return "Достигнут лимит: можно сохранить не более 10 ключей. Удалите лишний ключ и попробуйте снова.";
  return message || "Неизвестная ошибка базы данных";
}

/** Возвращает публичную проекцию строки: api_key сразу отбрасывается, добавляется маска. */
function toPublicRow(row: Record<string, unknown>): Record<string, unknown> {
  const apiKey = typeof row.api_key === "string" ? row.api_key : "";
  const rest = { ...row };
  delete rest.api_key; // api_key никогда не покидает сервер
  return { ...rest, key_mask: maskKey(apiKey) };
}

async function deactivateOthers(supabase: SupabaseClient, exceptId?: string): Promise<void> {
  if (exceptId) {
    await supabase.from("ai_keys").update({ is_active: false }).neq("id", exceptId);
  } else {
    await supabase.from("ai_keys").update({ is_active: false }).neq("id", "00000000-0000-0000-0000-000000000000");
  }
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
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ error: "Ожидается JSON-тело с action: list / create / update / activate / delete / check." }, 400, corsHeaders);
    }
    const action = (body as RowIn).action;
    const id = asText((body as RowIn).id);

    if (action === "list") {
      const { data, error } = await supabase
        .from("ai_keys")
        .select(`${PUBLIC_COLUMNS}, api_key`)
        .order("priority", { ascending: true })
        .order("created_at", { ascending: true })
        .limit(50);
      if (error) return jsonResponse({ error: dbErrorText(error.message ?? "", error.code) }, 500, corsHeaders);
      const keys = (data ?? []).map((row) => toPublicRow(row as Record<string, unknown>));
      return jsonResponse({ keys, count: keys.length, limit: AI_KEYS_LIMIT }, 200, corsHeaders);
    }

    if (action === "create") {
      const { count, error: countErr } = await supabase
        .from("ai_keys")
        .select("id", { count: "exact", head: true });
      if (countErr) return jsonResponse({ error: dbErrorText(countErr.message ?? "", countErr.code) }, 500, corsHeaders);
      if ((count ?? 0) >= AI_KEYS_LIMIT) {
        return jsonResponse({ error: `Лимит: можно сохранить не более ${AI_KEYS_LIMIT} ключей. Удалите или отредактируйте существующие.` }, 400, corsHeaders);
      }

      const check = validateKeyFields(body as RowIn, { requireApiKey: true });
      if (check.error || !check.fields) return jsonResponse({ error: check.error }, 400, corsHeaders);

      // Первый ключ автоматически становится активным; явный is_active=true гасит остальные.
      const wantActive = (body as RowIn).is_active === true;
      const forceActive = (count ?? 0) === 0;
      const insert: Record<string, unknown> = { ...check.fields, is_active: wantActive || forceActive };
      if (insert.is_active === true) await deactivateOthers(supabase);

      const { data, error } = await supabase.from("ai_keys").insert(insert).select(`${PUBLIC_COLUMNS}, api_key`).maybeSingle();
      if (error) return jsonResponse({ error: dbErrorText(error.message ?? "", error.code) }, 500, corsHeaders);
      return jsonResponse({ key: toPublicRow((data ?? {}) as Record<string, unknown>) }, 201, corsHeaders);
    }

    if (action === "update") {
      if (!id) return jsonResponse({ error: "Укажите id ключа." }, 400, corsHeaders);
      const patchIn = ((body as RowIn).patch ?? {}) as RowIn;
      const check = validateKeyFields(patchIn, { requireApiKey: false });
      if (check.error || !check.fields) return jsonResponse({ error: check.error }, 400, corsHeaders);
      const { data, error } = await supabase.from("ai_keys").update(check.fields).eq("id", id).select(`${PUBLIC_COLUMNS}, api_key`).maybeSingle();
      if (error) return jsonResponse({ error: dbErrorText(error.message ?? "", error.code) }, 500, corsHeaders);
      if (!data) return jsonResponse({ error: "Ключ не найден." }, 404, corsHeaders);
      return jsonResponse({ key: toPublicRow(data as Record<string, unknown>) }, 200, corsHeaders);
    }

    if (action === "activate") {
      if (!id) return jsonResponse({ error: "Укажите id ключа." }, 400, corsHeaders);
      const exists = await supabase.from("ai_keys").select("id").eq("id", id).maybeSingle();
      if (exists.error) return jsonResponse({ error: dbErrorText(exists.error.message ?? "", exists.error.code) }, 500, corsHeaders);
      if (!exists.data) return jsonResponse({ error: "Ключ не найден." }, 404, corsHeaders);
      await deactivateOthers(supabase, id);
      const { data, error } = await supabase.from("ai_keys").update({ is_active: true }).eq("id", id).select(`${PUBLIC_COLUMNS}, api_key`).maybeSingle();
      if (error) return jsonResponse({ error: dbErrorText(error.message ?? "", error.code) }, 500, corsHeaders);
      if (!data) return jsonResponse({ error: "Ключ не найден." }, 404, corsHeaders);
      return jsonResponse({ key: toPublicRow(data as Record<string, unknown>) }, 200, corsHeaders);
    }

    if (action === "delete") {
      if (!id) return jsonResponse({ error: "Укажите id ключа." }, 400, corsHeaders);
      const { error } = await supabase.from("ai_keys").delete().eq("id", id);
      if (error) return jsonResponse({ error: dbErrorText(error.message ?? "", error.code) }, 500, corsHeaders);
      return jsonResponse({ ok: true }, 200, corsHeaders);
    }

    if (action === "check") {
      if (!id) return jsonResponse({ error: "Укажите id ключа." }, 400, corsHeaders);
      const { data: row, error } = await supabase
        .from("ai_keys")
        .select("id, base_url, model, api_key")
        .eq("id", id)
        .maybeSingle();
      if (error) return jsonResponse({ error: dbErrorText(error.message ?? "", error.code) }, 500, corsHeaders);
      if (!row) return jsonResponse({ error: "Ключ не найден." }, 404, corsHeaders);
      const apiKey = typeof row.api_key === "string" ? row.api_key.trim() : "";
      if (!apiKey) {
        const hint = "Ключ пустой: отредактируйте запись и вставьте API-ключ.";
        await supabase.from("ai_keys").update({ last_status: "error", last_error: hint, last_checked_at: new Date().toISOString() }).eq("id", id);
        return jsonResponse({ ok: false, status: "error", hint }, 200, corsHeaders);
      }
      const baseUrl = (row.base_url ?? "").trim().replace(/\/+$/, "") || "https://api.z.ai/api/paas/v4";
      const model = (row.model ?? "").trim() || DEFAULT_MODEL;
      // Проверяем саму модель ключа, а при «временной» ошибке (перегружена 1305,
      // нет баланса 1113) — запасные бесплатные модели Z.ai: так видно, что ключ
      // рабочий, даже когда его основная модель временно не отвечает.
      const modelsToTry = [model, ...fallbackModelsFor(baseUrl, model)];
      let firstError: LlmError | null = null;
      let lastModelTried = model;
      try {
        let ok: CallLlmResult | null = null;
        for (const m of modelsToTry) {
          lastModelTried = m;
          try {
            ok = await callLlm({
              baseUrl,
              apiKey,
              model: m,
              payload: { max_tokens: 8, messages: [{ role: "user", content: "ping" }] },
              attempts: 2,
              timeoutMs: 30_000,
            });
            break; // модель ответила — ключ рабочий
          } catch (e) {
            const err = e instanceof LlmError ? e : new LlmError(String(e), { httpStatus: 0 });
            if (!firstError) firstError = err;
            if (!shouldTryNextModel(err)) break; // модель ни при чём — дальше не пробуем
          }
        }
        if (ok) {
          await supabase.from("ai_keys").update({ last_status: "ok", last_error: null, last_checked_at: new Date().toISOString() }).eq("id", id);
          return jsonResponse({ ok: true, status: "ok", model: ok.model, requestedModel: model, endpoint: ok.endpoint }, 200, corsHeaders);
        }
        throw firstError ?? new LlmError("Проверка не удалась", { httpStatus: 0 });
      } catch (e) {
        const err = e instanceof LlmError ? e : new LlmError(String(e), { httpStatus: 0 });
        const status = classifyFailure(err);
        await supabase.from("ai_keys").update({ last_status: status, last_error: err.message.slice(0, 500), last_checked_at: new Date().toISOString() }).eq("id", id);
        return jsonResponse({
          ok: false,
          status,
          error: err.message,
          httpStatus: err.details.httpStatus,
          providerCode: err.details.providerCode,
          providerMessage: err.details.providerMessage,
          hint: err.details.hint,
          model: lastModelTried,
          requestedModel: model,
          endpoint: `${baseUrl}/chat/completions`,
        }, 200, corsHeaders);
      }
    }

    return jsonResponse({ error: "Неизвестное действие. Используйте action: list / create / update / activate / delete / check." }, 400, corsHeaders);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500, corsHeaders);
  }
});
