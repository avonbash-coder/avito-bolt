/*
 * _shared/rate-limit.ts — общие лимиты этапа 1 (пункт 6.3).
 *
 * Данные лежат в таблице rate_events (миграция 20261216100000), доступ
 * только через service_role. Два RPC:
 *   rpc_rate_limit_acquire — окно N/мин + минимальный интервал между событиями;
 *   rpc_ai_token_quota     — дневная квота токенов ИИ (24 часа, оценка: символы/4).
 *
 * Правила для сообщений покупателям:
 *   - ответы ИИ: 5 сообщений в минуту, интервал 8–25 секунд;
 *   - ручная отправка продавцом: 20 сообщений в минуту, интервал 2–3 секунды;
 *   - тихие часы 23:00–08:00 — только для ИИ (часовой пояс QUIET_TZ,
 *     по умолчанию Asia/Yekaterinburg — город продавца из приложения);
 *   - setPrice — отдельный бакет, 6/мин и интервал 3 с;
 *   - превышение → HTTP 429 вызывающей стороне.
 */

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

export type RateReason = "rate_limit" | "too_soon" | "token_quota";

export type RateDecision = {
  allowed: boolean;
  reason?: RateReason;
  waitMs?: number;
  retryAfterSec?: number;
  used?: number;
  remaining?: number;
};

/** Ответы ИИ: 5 сообщений в минуту. */
export const AI_MESSAGES_PER_MINUTE = 5;

/** Минимальный интервал между ответами ИИ: джиттер 8–25 секунд. */
export function aiMessageGapJitterMs(): number {
  return 8_000 + Math.floor(Math.random() * 17_001);
}

/** Ручная отправка продавцом: 20 сообщений в минуту. */
export const MANUAL_MESSAGES_PER_MINUTE = 20;

/** Минимальный интервал между ручными сообщениями: джиттер 2–3 секунды. */
export function manualMessageGapJitterMs(): number {
  return 2_000 + Math.floor(Math.random() * 1_001);
}

/** setPrice — отдельный лимит (пункт 6.3): 6 изменений цены в минуту, интервал 3 с. */
export const SETPRICE_PER_MINUTE = 6;
export const SETPRICE_GAP_MS = 3_000;

/** Дневная квота токенов ИИ (оценка: символы/4). Меняется через AI_DAILY_TOKEN_LIMIT. */
export function aiDailyTokenLimit(): number {
  const env = Number((Deno.env.get("AI_DAILY_TOKEN_LIMIT") ?? "").trim());
  return Number.isFinite(env) && env > 0 ? env : 200_000;
}

/** Тихие часы 23:00–08:00 (пункт 6.3). true — сейчас отправлять нельзя. */
export function inQuietHours(nowMs = Date.now()): boolean {
  const tz = (Deno.env.get("QUIET_TZ") ?? "Asia/Yekaterinburg").trim() || "Asia/Yekaterinburg";
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "numeric", hour12: false }).format(nowMs),
  );
  return hour >= 23 || hour < 8;
}

/** Секунд до конца тихих часов (для текста ошибки). */
export function quietHoursRetryAfterSec(nowMs = Date.now()): number {
  const tz = (Deno.env.get("QUIET_TZ") ?? "Asia/Yekaterinburg").trim() || "Asia/Yekaterinburg";
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "numeric", hour12: false }).format(nowMs),
  );
  return hour >= 23 ? (31 - hour) * 3600 : (8 - hour) * 3600;
}

/** Ошибка «миграция не применена» — лимиты без rate_events не работают. */
function migrationError(where: string, cause: unknown): Error {
  const detail = cause instanceof Error && cause.message ? ` (${cause.message})` : "";
  return new Error(
    `Не работают лимиты отправки (${where}): таблица rate_events ещё не создана. Примените SQL-миграцию 20261216100000_stage1_safety.sql в Supabase → SQL Editor${detail}.`,
  );
}

/** RPC возвращает snake_case (wait_ms, retry_after_s) — приводим к RateDecision. */
function normalizeDecision(data: unknown): RateDecision {
  const raw = (data ?? {}) as Record<string, unknown>;
  const asNumber = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  return {
    allowed: raw.allowed === true,
    reason: typeof raw.reason === "string" ? raw.reason as RateReason : undefined,
    waitMs: asNumber(raw.wait_ms) ?? asNumber(raw.waitMs),
    retryAfterSec: asNumber(raw.retry_after_s) ?? asNumber(raw.retryAfterSec),
    used: asNumber(raw.used),
    remaining: asNumber(raw.remaining),
  };
}

/** Захват слота на ручную отправку продавцом (бакет manual_message). */
export async function acquireManualMessageSlot(supabase: SupabaseClient): Promise<RateDecision> {
  const { data, error } = await supabase.rpc("rpc_rate_limit_acquire", {
    p_bucket: "manual_message",
    p_max: MANUAL_MESSAGES_PER_MINUTE,
    p_window_sec: 60,
    p_min_gap_ms: manualMessageGapJitterMs(),
  });
  if (error) throw migrationError("manual_message", error);
  return normalizeDecision(data);
}

/** Захват слота на ответ ИИ (бакет ai_message). */
export async function acquireAiMessageSlot(supabase: SupabaseClient): Promise<RateDecision> {
  const { data, error } = await supabase.rpc("rpc_rate_limit_acquire", {
    p_bucket: "ai_message",
    p_max: AI_MESSAGES_PER_MINUTE,
    p_window_sec: 60,
    p_min_gap_ms: aiMessageGapJitterMs(),
  });
  if (error) throw migrationError("ai_message", error);
  return normalizeDecision(data);
}

/** Захват слота на смену цены объявления (бакет set_price — отдельный лимит). */
export async function acquireSetPriceSlot(supabase: SupabaseClient): Promise<RateDecision> {
  const { data, error } = await supabase.rpc("rpc_rate_limit_acquire", {
    p_bucket: "set_price",
    p_max: SETPRICE_PER_MINUTE,
    p_window_sec: 60,
    p_min_gap_ms: SETPRICE_GAP_MS,
  });
  if (error) throw migrationError("set_price", error);
  return normalizeDecision(data);
}

/** Проверка дневной квоты токенов ИИ (p_record=false) или запись расхода (true). */
export async function aiTokenQuota(
  supabase: SupabaseClient,
  tokens: number,
  record: boolean,
): Promise<RateDecision> {
  const { data, error } = await supabase.rpc("rpc_ai_token_quota", {
    p_tokens: Math.max(0, Math.round(tokens)),
    p_daily_max: aiDailyTokenLimit(),
    p_record: record,
  });
  if (error) throw migrationError("ai_tokens", error);
  return normalizeDecision(data);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ждёт освобождения слота не дольше maxWaitMs (несколько коротких попыток:
 * джиттер пересчитывается на каждый вызов). Возвращает готовое к отправке
 * true либо false (превышен лимит или ждать слишком долго —
 * вызывающий код отвечает 429 с retryAfterSec).
 */
export async function waitForMessageSlot(
  supabase: SupabaseClient,
  maxWaitMs: number,
  kind: "manual" | "ai" = "ai",
): Promise<{ ok: true } | { ok: false; decision: RateDecision }> {
  const acquire = kind === "manual" ? acquireManualMessageSlot : acquireAiMessageSlot;
  let waited = 0;
  let last: RateDecision | undefined;
  while (waited <= maxWaitMs) {
    const decision = await acquire(supabase);
    if (decision.allowed) return { ok: true };
    last = decision;
    // rate_limit (окно в минуту) — минуту не ждём, сразу 429 вызывающему коду.
    if (decision.reason !== "too_soon") break;
    const sleepMs = Math.min(decision.waitMs ?? 0, maxWaitMs - waited);
    if (sleepMs <= 0) break;
    await sleep(sleepMs);
    waited += sleepMs;
  }
  return { ok: false, decision: last ?? { allowed: false, reason: "rate_limit" } };
}
