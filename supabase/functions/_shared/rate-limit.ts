/*
 * _shared/rate-limit.ts — общие лимиты этапа 1 (пункт 6.3).
 *
 * Данные лежат в таблице rate_events (миграция 20261216100000), доступ
 * только через service_role. Два RPC:
 *   rpc_rate_limit_acquire — окно N/мин + минимальный интервал между событиями;
 *   rpc_ai_token_quota     — дневная квота токенов ИИ (24 часа, оценка: символы/4).
 *
 * Правила для сообщений покупателям:
 *   - 5 сообщений в минуту (задание: 4–6);
 *   - интервал между отправками — джиттер 8–25 секунд (человеческий ритм);
 *   - тихие часы 23:00–08:00 (часовой пояс QUIET_TZ, по умолчанию
 *     Asia/Yekaterinburg — город продавца из приложения);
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

/** Сообщений покупателям в минуту: середина заданного диапазона 4–6. */
export const MESSAGES_PER_MINUTE = 5;

/** Минимальный интервал между отправками сообщений: джиттер 8–25 секунд. */
export function messageGapJitterMs(): number {
  return 8_000 + Math.floor(Math.random() * 17_001);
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

/** Захват слота на отправку сообщения покупателю (бакет avito_message). */
export async function acquireMessageSlot(supabase: SupabaseClient): Promise<RateDecision> {
  const { data, error } = await supabase.rpc("rpc_rate_limit_acquire", {
    p_bucket: "avito_message",
    p_max: MESSAGES_PER_MINUTE,
    p_window_sec: 60,
    p_min_gap_ms: messageGapJitterMs(),
  });
  if (error) throw migrationError("avito_message", error);
  return (data ?? { allowed: false }) as RateDecision;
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
  return (data ?? { allowed: false }) as RateDecision;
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
  return (data ?? { allowed: false }) as RateDecision;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ждёт освобождения слота не дольше maxWaitMs (несколько коротких попыток:
 * джиттер пересчитывается на каждый вызов). Возвращает готовое к отправке
 * true либо false (превышен лимит 5/мин или ждать слишком долго —
 * вызывающий код отвечает 429 с retryAfterSec).
 */
export async function waitForMessageSlot(
  supabase: SupabaseClient,
  maxWaitMs: number,
): Promise<{ ok: true } | { ok: false; decision: RateDecision }> {
  let waited = 0;
  let last: RateDecision | undefined;
  while (waited <= maxWaitMs) {
    const decision = await acquireMessageSlot(supabase);
    if (decision.allowed) return { ok: true };
    last = decision;
    // rate_limit (5/мин) — минуту не ждём, сразу 429 вызывающему коду.
    if (decision.reason !== "too_soon") break;
    const sleepMs = Math.min(decision.waitMs ?? 0, maxWaitMs - waited);
    if (sleepMs <= 0) break;
    await sleep(sleepMs);
    waited += sleepMs;
  }
  return { ok: false, decision: last ?? { allowed: false, reason: "rate_limit" } };
}
