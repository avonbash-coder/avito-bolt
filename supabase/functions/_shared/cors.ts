/*
 * _shared/cors.ts — CORS для Edge-функций (единый модуль всех 8 функций).
 *
 * Разрешённые origins:
 *   1. Мобильное приложение (Capacitor WebView): https://localhost (Android),
 *      http://localhost (старые Android-сборки) и capacitor://localhost (iOS)
 *      — разрешены ВСЕГДА, без настройки.
 *      Это собственное приложение; данные защищены проверкой X-App-Secret
 *      внутри функции, а не CORS.
 *   2. SITE_ORIGIN из Supabase Secrets (адрес боевого сайта), если задан.
 *   3. http://localhost:5173 и http://127.0.0.1:5173 — локальная разработка (Vite).
 *
 * SITE_ORIGIN не задан → fallback «*»: Access-Control-Allow-Origin: * для
 * любых origin, запросы не отклоняются (веб-версия и APK работают без
 * дополнительной настройки; защита — X-App-Secret в каждой функции).
 *
 * SITE_ORIGIN задан → строгий режим: неизвестный Origin (не приложение,
 * не сайт, не локальная разработка) получает HTTP 403 без CORS-заголовков —
 * браузерный скрипт с чужого домена не сможет вызывать функцию.
 *
 * Запрос без заголовка Origin (curl, сервер-сервер) — не CORS-сценарий:
 * пропускаем без Access-Control-Allow-Origin, доступ всё равно закрыт
 * проверкой X-App-Secret внутри функции.
 *
 * PREFLIGHT (фикс 403 из APK, декабрь 2026): OPTIONS обрабатывается САМОЙ
 * ПЕРВОЙ строкой Deno.serve в каждой функции — до проверки X-App-Secret и
 * любых других проверок. Ответ 204 с пустым телом и CORS-заголовками.
 * Preflight с WebView-origin приложения не отклоняется НИКОГДА.
 */

/** Локальные адреса разработки (Vite по умолчанию — порт 5173). */
export const ALLOWED_DEV_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];

/**
 * Origins мобильного приложения (Capacitor WebView).
 * Android: схема https, хост localhost (по умолчанию в Capacitor 5+);
 * старые сборки могут отдавать http://localhost.
 * iOS: capacitor://localhost.
 */
export const ALLOWED_APP_ORIGINS = ["https://localhost", "http://localhost", "capacitor://localhost"];

/** CORS-заголовки для ответа этому origin (allowOrigin — конкретный origin или «*»). */
function corsHeadersFor(allowOrigin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-app-secret",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

export type CorsResult =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; response: Response };

/** Проверка Origin и подготовка CORS-заголовков для этого запроса. */
export function resolveCors(req: Request): CorsResult {
  const origin = req.headers.get("origin");
  // curl / запрос сервер-сервер: не CORS-сценарий.
  if (!origin) return { ok: true, headers: {} };

  // Мобильное приложение (Capacitor WebView) — всегда разрешено.
  if (ALLOWED_APP_ORIGINS.includes(origin)) {
    return { ok: true, headers: corsHeadersFor(origin) };
  }

  const site = (Deno.env.get("SITE_ORIGIN") ?? "").trim();

  // SITE_ORIGIN не задан — fallback «*»: никого не отклоняем (фикс 403 из APK).
  if (!site) {
    return { ok: true, headers: corsHeadersFor("*") };
  }

  // Строгий режим: боевой сайт + локальная разработка + приложение.
  if (origin !== site && !ALLOWED_DEV_ORIGINS.includes(origin)) {
    const body = JSON.stringify({
      error: `CORS: origin «${origin}» запрещён. Разрешены только: ${[site, ...ALLOWED_DEV_ORIGINS, ...ALLOWED_APP_ORIGINS].join(", ")}. Мобильному приложению ничего настраивать не нужно; для боевого сайта задайте SITE_ORIGIN в Supabase Secrets.`,
    });
    return {
      ok: false,
      response: new Response(body, {
        status: 403,
        headers: { "Content-Type": "application/json", "Vary": "Origin" },
      }),
    };
  }
  return { ok: true, headers: corsHeadersFor(origin) };
}

/**
 * Ответ на preflight OPTIONS: 204, пустое тело, CORS-заголовки.
 * Вызывается САМОЙ ПЕРВОЙ строкой Deno.serve, до проверки X-App-Secret.
 */
export function corsPreflight(req: Request): Response {
  const cors = resolveCors(req);
  if (!cors.ok) return cors.response;
  return new Response(null, { status: 204, headers: cors.headers });
}
