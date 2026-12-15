/*
 * _shared/keys.ts — цепочка ИИ-ключей с безопасным автопереключением.
 *
 * Источники ключей по порядку:
 *   1. Активные записи таблицы ai_keys (is_active = true, сортировка по
 *      priority ASC, затем по created_at). До 10 вариантов.
 *   2. Резерв — как раньше: Deno.env.get("AI_API_KEY") + Base URL/модель
 *      из таблицы settings (используется, если в ai_keys нет активного
 *      ключа, и как последняя попытка после неудачных ключей из базы).
 *
 * Автопереключение работает на ДВУХ уровнях:
 *   1) МОДЕЛЬ (Z.ai): если выбранная модель отказала по «временной» причине —
 *      перегрузка/лимит (1302/1305/1313, 429), 5xx, нет баланса на платной
 *      модели (1113) или модель неизвестна (1211) — тот же ключ автоматически
 *      пробуют на запасных БЕСПЛАТНЫХ моделях Z.ai: текстовые glm-4.5-flash ↔
 *      glm-4.7-flash, зрительная glm-4.5v → бесплатная зрительная glm-4.6v-flash.
 *      Лимиты бесплатных моделей считаются отдельно, и когда одна «перегружена»
 *      (широко известная напасть glm-4.7-flash, код 1305), соседняя часто отвечает.
 *   2) КЛЮЧ: если запасные модели не помогли (или ошибка «ключ не принят»
 *      401/403) — пробуется следующий ключ по priority.
 *
 * Статусы в ai_keys: успех — last_status='ok'; ошибка — 'error' |
 * 'rate_limit' | 'no_balance' (классификация по ПЕРВОЙ ошибке кандидата)
 * и last_error (текст БЕЗ самого ключа).
 *
 * modelOverride (необязательно): подменяет модель для конкретного кандидата.
 * Используется для анализа фото в «Уникализации фото»: текстовые модели не
 * видят картинки, поэтому запросы с фото на Z.ai идут на зрительную модель
 * glm-4.5v (платная, копейки за запрос), а её запасная — бесплатная
 * зрительная glm-4.6v-flash.
 *
 * БЕЗОПАСНОСТЬ: api_key нигде не логируется и не возвращается наружу.
 */

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { callLlm, LlmError, sanitizeModel, type LlmDetails } from "./llm.ts";

export const DEFAULT_BASE_URL = "https://api.z.ai/api/paas/v4";
// DEFAULT_MODEL — glm-4.5-flash: из бесплатных моделей Z.ai она по данным
// сообщества (декабрь 2026) самая стабильная — glm-4.7-flash и glm-4.6v-flash
// в это время часто отвечали «1305 перегружен», glm-4.5-flash отвечала.
// Если перегрузится и она — цепочка ниже автоматически попробует glm-4.7-flash.
export const DEFAULT_MODEL = "glm-4.5-flash";
export const AI_KEYS_LIMIT = 10;

export type KeySource = "db" | "env";

export type AiCandidate = {
  source: KeySource;
  /** id строки ai_keys — только для source = "db". */
  id?: string;
  /** Понятное название: «Z.ai Free 1» или «Supabase Secrets: AI_API_KEY». */
  title: string;
  provider: string;
  baseUrl: string;
  /** Секрет — живёт только внутри этой структуры, наружу не уходит. */
  apiKey: string;
  model: string;
  priority: number;
};

/** Публичное описание использованного варианта (без секрета). */
export type UsedKeyInfo = { source: KeySource; title: string; model: string; priority: number };

export type ChainOutcome = {
  content: string;
  endpoint: string;
  model: string;
  httpStatus: number;
  used: UsedKeyInfo;
};

export type KeyStatus = "ok" | "error" | "rate_limit" | "no_balance";

const NO_BALANCE_CODES = new Set(["1113", "1308", "1309", "1310", "1315", "1316", "1317"]);
const RATE_LIMIT_CODES = new Set(["1302", "1305", "1313"]);
/** Ошибки «этот ключ/модель не подходит» — тоже повод попробовать следующий. */
const KEY_MISMATCH_CODES = new Set(["1211", "1220", "1311"]);

/** Бесплатные текстовые Flash-модели Z.ai — взаимозаменяемы для текстовых задач. */
const ZAI_FREE_TEXT_MODELS = ["glm-4.5-flash", "glm-4.7-flash"];
/** Бесплатная зрительная модель Z.ai (видит фото). */
const ZAI_FREE_VISION_MODEL = "glm-4.6v-flash";

/** Запасные модели для той же пары ключ+Base URL (только для Z.ai):
 *  зрительную glm-4.5v заменяет бесплатная зрительная, текстовые — друг
 *  другом; для платной/неизвестной модели запас — обе бесплатные текстовые.
 *  Для других провайдеров (DeepSeek, OpenRouter и т.д.) — пусто: их лимиты
 *  к моделям Z.ai отношения не имеют, и подмена модели была бы сюрпризом. */
export function fallbackModelsFor(baseUrl: string, model: string): string[] {
  if (!/z\.ai/i.test(baseUrl ?? "")) return [];
  const m = (model ?? "").toLowerCase();
  if (m === "glm-4.5v") return [ZAI_FREE_VISION_MODEL];
  if (ZAI_FREE_TEXT_MODELS.includes(m)) return ZAI_FREE_TEXT_MODELS.filter((x) => x !== m);
  return [...ZAI_FREE_TEXT_MODELS];
}

/** Стоит ли после этой ошибки пробовать ДРУГУЮ МОДЕЛЬ на том же ключе:
 *  перегрузка/лимит (1302/1305/1313, 429), 5xx и «нет баланса/неизвестная
 *  модель» (1113, 1211 и др.) — да; 401/403 (ключ не принят), 1301
 *  (чувствительный контент), 1261 (слишком длинный запрос), сеть/таймаут — нет. */
export function shouldTryNextModel(err: LlmError): boolean {
  const { httpStatus, providerCode } = err.details;
  if (providerCode && (RATE_LIMIT_CODES.has(providerCode) || NO_BALANCE_CODES.has(providerCode) || KEY_MISMATCH_CODES.has(providerCode))) return true;
  if (httpStatus === 429 || httpStatus >= 500) return true;
  return false;
}

/** Классификация ошибки для last_status в ai_keys. */
export function classifyFailure(err: LlmError): KeyStatus {
  const { httpStatus, providerCode } = err.details;
  if (providerCode && NO_BALANCE_CODES.has(providerCode)) return "no_balance";
  if (providerCode && RATE_LIMIT_CODES.has(providerCode)) return "rate_limit";
  if (httpStatus === 429) return "rate_limit";
  return "error";
}

/** Стоит ли после этой ошибки пробовать следующий ключ из цепочки. */
export function shouldTryNextKey(err: LlmError): boolean {
  const { httpStatus, providerCode } = err.details;
  if (httpStatus === 0) return true; // сеть/таймаут
  if (httpStatus === 429) return true; // любой 429, в т.ч. без кода
  if (httpStatus >= 500) return true; // серверная ошибка провайдера
  if (httpStatus === 401 || httpStatus === 403) return true; // ключ не принят
  if (providerCode && (NO_BALANCE_CODES.has(providerCode) || RATE_LIMIT_CODES.has(providerCode) || KEY_MISMATCH_CODES.has(providerCode))) {
    return true;
  }
  return false;
}

/**
 * Загружает цепочку вариантов: активные ключи из ai_keys (≤10) + резерв
 * из Secrets (AI_API_KEY) с настройками Base URL/модели из settings.
 * Пустой api_key в базе пропускается.
 */
export async function loadAiCandidates(
  supabase: SupabaseClient,
  opts: { fallbackBaseUrl: string; fallbackModel: string },
): Promise<AiCandidate[]> {
  const candidates: AiCandidate[] = [];

  const { data: rows, error } = await supabase
    .from("ai_keys")
    .select("id, title, provider, base_url, model, api_key, priority, is_active")
    .eq("is_active", true)
    .order("priority", { ascending: true })
    .order("created_at", { ascending: true })
    .limit(AI_KEYS_LIMIT);

  // Таблицы может ещё не быть (миграция не выполнена) — тогда работаем на резерве.
  if (!error) {
    for (const row of rows ?? []) {
      const apiKey = typeof row.api_key === "string" ? row.api_key.trim() : "";
      if (!apiKey) continue;
      candidates.push({
        source: "db",
        id: row.id,
        title: (row.title ?? "").trim() || "Ключ из «ИИ-ключей»",
        provider: (row.provider ?? "").trim() || "openai-compatible",
        baseUrl: (row.base_url ?? "").trim() || DEFAULT_BASE_URL,
        apiKey,
        model: sanitizeModel(row.model ?? "") || DEFAULT_MODEL,
        priority: typeof row.priority === "number" ? row.priority : 100,
      });
    }
  }

  // Резерв — Secrets + settings, ровно как работало раньше.
  const envKey = (Deno.env.get("AI_API_KEY") ?? "").trim();
  if (envKey) {
    candidates.push({
      source: "env",
      title: "Supabase Secrets: AI_API_KEY",
      provider: "env",
      baseUrl: opts.fallbackBaseUrl || DEFAULT_BASE_URL,
      apiKey: envKey,
      model: opts.fallbackModel || DEFAULT_MODEL,
      priority: 1000,
    });
  }

  return candidates;
}

/** Записывает статус проверки ключа. Текст ошибки — без самого ключа. */
async function markKeyStatus(
  supabase: SupabaseClient,
  id: string,
  status: KeyStatus,
  errorText?: string,
): Promise<void> {
  try {
    await supabase
      .from("ai_keys")
      .update({
        last_status: status,
        last_error: status === "ok" ? null : (errorText ?? "").slice(0, 500),
        last_checked_at: new Date().toISOString(),
      })
      .eq("id", id);
  } catch {
    // статус не критичен для основного потока — молча продолжаем
  }
}

/** Компактная строка сбоя одной модели (без секрета). */
function failureLine(c: AiCandidate, d: LlmDetails, message: string, triedModel: string): string {
  const parts = [`«${c.title}» [модель ${triedModel}]`];
  if (d.httpStatus) parts.push(`HTTP ${d.httpStatus}`);
  if (d.providerCode) parts.push(`код ${d.providerCode}`);
  if (d.providerMessage) parts.push(`— ${d.providerMessage.slice(0, 160)}`);
  if (!d.httpStatus && !d.providerCode && !d.providerMessage) parts.push(`— ${message.slice(0, 160)}`);
  return parts.join(" ");
}

export type ChainOptions = {
  /** Base URL из settings — используется резервным вариантом (Secrets). */
  fallbackBaseUrl: string;
  /** Модель из settings — используется резервным вариантом (Secrets). */
  fallbackModel: string;
  /** Тело запроса без поля model — добавляется для каждого варианта свой. */
  payload: Record<string, unknown>;
  /** Попыток на ОДНУ модель (по умолчанию 2, если есть запасные модели, иначе 3).
   *  Паузы между попытками: 2 и 5 секунд при 429/5xx. */
  attempts?: number;
  timeoutMs?: number;
  /** Подмена модели для конкретного кандидата: например, зрительная модель
   *  glm-4.5v для анализа фото на Z.ai. Не задано — модель кандидата. */
  modelOverride?: (candidate: { baseUrl: string; model: string }) => string | undefined;
};

/**
 * Главная точка входа для всех ИИ-функций: перебирает ключи по priority,
 * для каждого ключа — основную модель и запасные бесплатные (Z.ai), пишет
 * статусы в ai_keys и возвращает ответ с пометкой, какой вариант сработал.
 */
export async function callLlmChain(supabase: SupabaseClient, args: ChainOptions): Promise<ChainOutcome> {
  const candidates = await loadAiCandidates(supabase, {
    fallbackBaseUrl: args.fallbackBaseUrl,
    fallbackModel: args.fallbackModel,
  });

  if (!candidates.length) {
    throw new LlmError(
      "Ни одного ключа ИИ не найдено: нет активного ключа в «ИИ-ключах» (Настройки) и не задан AI_API_KEY в Supabase Secrets. [HTTP 0]",
      {
        httpStatus: 0,
        hint: "Добавьте ключ в Настройки → блок «ИИ-ключи (до 10)» и сделайте его активным, либо задайте AI_API_KEY в Supabase Secrets (Edge Functions → Secrets).",
      },
    );
  }

  let lastError: LlmError | null = null;
  let lastCandidate: AiCandidate | null = null;
  const failures: string[] = [];

  for (const candidate of candidates) {
    lastCandidate = candidate;
    // Фактическая модель: подмена (например, зрение для фото) или модель кандидата
    const effectiveModel = args.modelOverride?.(candidate) ?? candidate.model;
    // Основная модель + запасные бесплатные (Z.ai): если выбранная «перегружена»
    // (1305) — соседняя часто отвечает, лимиты у бесплатных моделей отдельные.
    const modelsToTry = [effectiveModel, ...fallbackModelsFor(candidate.baseUrl, effectiveModel)];
    // Запасные модели есть — на каждую модель меньше автоповторов (2 вместо 3),
    // чтобы общее время ожидания оставалось в пределах десятка секунд.
    const attemptsPerModel = args.attempts ?? (modelsToTry.length > 1 ? 2 : 3);

    const candidateLines: string[] = [];
    let firstError: LlmError | null = null;

    for (const tryModel of modelsToTry) {
      try {
        const res = await callLlm({
          baseUrl: candidate.baseUrl,
          apiKey: candidate.apiKey,
          model: tryModel,
          payload: args.payload,
          attempts: attemptsPerModel,
          timeoutMs: args.timeoutMs,
        });
        if (candidate.source === "db" && candidate.id) {
          await markKeyStatus(supabase, candidate.id, "ok");
        }
        return {
          content: res.content,
          endpoint: res.endpoint,
          model: res.model,
          httpStatus: res.httpStatus,
          used: { source: candidate.source, title: candidate.title, model: res.model, priority: candidate.priority },
        };
      } catch (e) {
        const err = e instanceof LlmError ? e : new LlmError(String(e), { httpStatus: 0 });
        if (!firstError) firstError = err;
        candidateLines.push(failureLine(candidate, err.details, err.message, tryModel));
        // Ошибка не связана с моделью (ключ не принят, контент, длина) —
        // остальные модели пробовать бессмысленно.
        if (!shouldTryNextModel(err)) break;
      }
    }

    // Все модели этого кандидата не ответили — фиксируем статус и идём к следующему ключу.
    const err = firstError ?? new LlmError("Неизвестная ошибка обращения к ИИ", { httpStatus: 0 });
    lastError = err;
    failures.push(...candidateLines);
    if (candidate.source === "db" && candidate.id) {
      await markKeyStatus(supabase, candidate.id, classifyFailure(err), candidateLines.join(" | ").slice(0, 500));
    }
    if (!shouldTryNextKey(err)) break; // ошибка не «переходная» — дальше ключи не помогут
  }

  // Ни один вариант не сработал — понятная сводка без упоминания ключей.
  const d = lastError?.details ?? { httpStatus: 0 };
  const summary = [
    `Не удалось получить ответ ИИ: исчерпаны все варианты (попыток: ${failures.length}).`,
    ...failures.map((line) => `• ${line}`),
  ].join(" ");
  throw new LlmError(summary, {
    httpStatus: d.httpStatus ?? 0,
    providerCode: d.providerCode,
    providerMessage: d.providerMessage,
    model: lastCandidate?.model,
    endpoint: lastCandidate ? `${lastCandidate.baseUrl.replace(/\/+$/, "")}/chat/completions` : undefined,
    hint: "Проверьте статусы ключей в Настройках → «ИИ-ключи (до 10)» (кнопка «Проверить» у каждого ключа) и резервный AI_API_KEY в Supabase Secrets. Если ошибка — «перегружен» (код 1305), просто подождите пару минут и повторите: бесплатные модели Z.ai перегружаются волнами, приложение пробует их по очереди автоматически.",
  });
}
