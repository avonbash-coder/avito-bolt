/*
 * _shared/cors.ts — строгий CORS для Edge-функций (пункт 6.4).
 *
 * Разрешённые origins:
 *   1. SITE_ORIGIN из Supabase Secrets (адрес боевого сайта);
 *   2. http://localhost:5173 и http://127.0.0.1:5173 — локальная разработка (Vite).
 * Запрос с неизвестным Origin получает HTTP 403 без CORS-заголовков —
 * браузерный скрипт с чужого домена не сможет вызывать функцию.
 *
 * Если заголовка Origin нет вовсе (curl, запрос сервер-сервер) — это не
 * CORS-сценарий: пропускаем без Access-Control-Allow-Origin, доступ всё
 * равно закрыт проверкой X-App-Secret внутри функции.
 *
 * ВАЖНО: Access-Control-Allow-Origin отражает конкретный разрешённый
 * Origin (не «*»), чтобы вместе с ошибками и статусами 429/403 ответ
 * читался браузером того же origin.
 */

/** Локальные адреса разработки (Vite по умолчанию — порт 5173). */
export const ALLOWED_DEV_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];

/** Список разрешённых origins: SITE_ORIGIN (если задан) + локальная разработка. */
export function allowedOrigins(): string[] {
  const list = [...ALLOWED_DEV_ORIGINS];
  const site = (Deno.env.get("SITE_ORIGIN") ?? "").trim();
  if (site) list.push(site);
  return list;
}

export type CorsResult =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; response: Response };

/** Проверка Origin и подготовка CORS-заголовков для этого запроса. */
export function resolveCors(req: Request): CorsResult {
  const origin = req.headers.get("origin");
  if (!origin) return { ok: true, headers: {} };
  const allowed = allowedOrigins();
  if (!allowed.includes(origin)) {
    const body = JSON.stringify({
      error: `CORS: origin «${origin}» запрещён. Разрешены только: ${allowed.join(", ")}. Для боевого сайта задайте SITE_ORIGIN в Supabase Secrets.`,
    });
    return {
      ok: false,
      response: new Response(body, {
        status: 403,
        headers: { "Content-Type": "application/json", "Vary": "Origin" },
      }),
    };
  }
  return {
    ok: true,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey, X-App-Secret",
      "Vary": "Origin",
    },
  };
}

/** Ответ на preflight OPTIONS (только с разрешённого origin). */
export function corsPreflight(req: Request): Response {
  const cors = resolveCors(req);
  if (!cors.ok) return cors.response;
  return new Response(null, { status: 200, headers: cors.headers });
}
