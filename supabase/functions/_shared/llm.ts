/*
 * _shared/llm.ts — общий модуль обращения к LLM-провайдеру (Z.ai и другие
 * OpenAI-совместимые API). Используется функциями ai-chat, ai-tools,
 * ai-analytics, generate-listing.
 *
 * Что делает:
 *   1. Отправляет POST {baseUrl}/chat/completions с Authorization: Bearer.
 *   2. При любом не-2xx ответе ЧИТАЕТ ТЕЛО ответа и достаёт error.code /
 *      error.message (формат Z.ai: {"error":{"code":"1302","message":"..."}}).
 *   3. Подбирает человекопонятную подсказку на русском (hint) по коду Z.ai
 *      (1113, 1302, 1305, 1308, 1310, 1311, 1313, 1316, 1317, 1211, ...).
 *   4. При «временных» 429 (1302 rate limit / 1305 перегрузка), 5xx и сетевых
 *      сбоях/таймаутах делает автоповторы: 2 попытка через 2 секунды, 3 попытка
 *      ещё через 5 секунд (по умолчанию attempts = 3). Код 1113 НЕ повторяется —
 *      причина в настройках (ключ/эндпоинт/баланс), повтор ничего не изменит.
 *      Таймаут одного запроса — 60 секунд: бесплатные модели Z.ai под нагрузкой
 *      генерируют развёрнутый ответ дольше 30 секунд (проверка ключа отвечает
 *      за секунды, потому что просит короткий ответ, чат — длинный).
 *   5. Для Z.ai автоматически добавляет thinking.type="disabled", если функция
 *      не задала его сама (см. callLlm).
 *   6. Нигде не логирует и не возвращает AI_API_KEY и APP_SHARED_SECRET.
 *
 * Официальная таблица кодов Z.ai: https://docs.z.ai/api-reference/api-code
 */

export type LlmDetails = {
  /** HTTP-статус ответа провайдера (например 429). 0 = сеть/таймаут. */
  httpStatus: number;
  /** Внутренний код Z.ai из тела ответа (например "1302"). */
  providerCode?: string;
  /** Исходное сообщение Z.ai из тела ответа. */
  providerMessage?: string;
  /** Имя модели, к которой обращались (очищенное от приписок). */
  model?: string;
  /** Полный URL запроса. Ключ в URL никогда не передаётся. */
  endpoint?: string;
  /** Человеческое объяснение и что делать. */
  hint?: string;
  /** Был ли выполнен автоповтор. */
  retried?: boolean;
};

export class LlmError extends Error {
  details: LlmDetails;
  constructor(message: string, details: LlmDetails) {
    super(message);
    this.name = "LlmError";
    this.details = details;
  }
}

/** Убирает приписки вида «(Бесплатно)» — в API уходит чистый код модели. */
export function sanitizeModel(model: string): string {
  const trimmed = (model ?? "").trim();
  const paren = trimmed.indexOf("(");
  return (paren > 0 ? trimmed.slice(0, paren) : trimmed).trim();
}

type ZaiErrorShape = {
  error?: { code?: unknown; message?: unknown };
  code?: unknown;
  message?: unknown;
};

/** Безопасно достаёт код и сообщение ошибки провайдера из тела ответа. */
function readProviderError(raw: string): { code?: string; message?: string } {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as ZaiErrorShape;
    const obj = parsed?.error ?? parsed;
    const code =
      typeof obj?.code === "string" || typeof obj?.code === "number"
        ? String(obj.code)
        : undefined;
    const message = typeof obj?.message === "string" ? obj.message : undefined;
    return { code, message };
  } catch {
    // тело не JSON — вернём первые строки как сообщение, чтобы не потерять контекст
    const snippet = raw.slice(0, 200).replace(/\s+/g, " ").trim();
    return snippet ? { message: snippet } : {};
  }
}

/** Подсказка на русском по коду ошибки Z.ai (docs.z.ai/api-reference/api-code). */
function hintFor(status: number, code: string | undefined, model: string): string {
  switch (code) {
    case "1113":
      return "Нет баланса или пакета у ключа Z.ai. Если ключ выпущен для подписки GLM Coding Plan — смените Base URL на https://api.z.ai/api/coding/paas/v4 (подписка работает только на этом адресе). Если ключ обычный (Standard API) — проверьте баланс в кабинете Z.ai и что модель бесплатная: glm-4.5-flash или glm-4.7-flash. Для анализа фото нужна зрительная модель (glm-4.5v или бесплатная glm-4.6v-flash).";
    case "1302":
      return "Слишком много запросов подряд: у бесплатных Flash-моделей Z.ai допускается почти один одновременный запрос. Подождите 10–30 секунд и повторите. Приложение автоматически пробует соседнюю бесплатную модель и запасные ключи, если они заданы; при частых ошибках добавьте запасной ключ в блок «ИИ-ключи» (Настройки).";
    case "1305":
      return "Серверы Z.ai временно перегружены — обычно помогает повтор через 10–30 секунд. Бесплатные модели Z.ai перегружаются по очереди, поэтому приложение автоматически пробует соседнюю бесплатную модель (glm-4.5-flash ↔ glm-4.7-flash) и только потом сообщает об ошибке. Если «перегружен» случается часто — добавьте запасной ключ в блок «ИИ-ключи» (Настройки).";
    case "1308":
    case "1310":
    case "1316":
    case "1317":
      return "Лимит пакета Z.ai исчерпан, лимит сбросится автоматически (точное время — в сообщении Z.ai ниже). Можно подождать или проверить пакет в кабинете Z.ai.";
    case "1309":
      return "Подписка GLM Coding Plan истекла. Продлите её на z.ai/subscribe или используйте обычный ключ Standard API с бесплатной моделью.";
    case "1311":
      return `Модель ${model || "выбранная"} не входит в ваш тариф Z.ai. Выберите бесплатную Flash-модель (glm-4.5-flash, glm-4.7-flash) или другой тариф. Для анализа фото используются зрительные модели: glm-4.5v (нужен небольшой баланс) или бесплатная glm-4.6v-flash.`;
    case "1313":
      return "Частота запросов ограничена политикой честного использования Z.ai. Сделайте паузу на несколько минут.";
    case "1315":
      return "Этот ключ работает только с энтерпрайз-пакетом. Выпустите в кабинете Z.ai ключ от нужного продукта (Standard API или Coding Plan).";
    case "1211":
      return "Z.ai не знает такое имя модели. Укажите модель без приписок, например glm-4.5-flash (для Base URL https://api.z.ai/api/paas/v4).";
    case "1220":
      return "У ключа нет доступа к этой модели или методу. Проверьте права ключа и тариф в кабинете Z.ai.";
    case "1000":
    case "1001":
    case "1003":
      return "Ключ не принят (ошибка авторизации Z.ai). Проверьте, что в Secrets → AI_API_KEY лежит свежий ключ без пробелов и переносов строк.";
    case "1005":
      return "У аккаунта Z.ai включена двухфакторная аутентификация. Подтвердите её в кабинете или выпустите новый ключ.";
    case "1261":
      return "Запрос слишком длинный для этой модели. Сократите переписку или описание товара и повторите.";
    case "1301":
      return "Z.ai отклонила запрос из-за потенциально чувствительного контента. Переформулируйте текст.";
    default:
      if (status === 401) return "Ключ не принят (HTTP 401). Проверьте AI_API_KEY в Supabase Secrets.";
      if (status === 403) return "Доступ запрещён (HTTP 403). Проверьте права ключа и тариф в кабинете Z.ai.";
      if (status === 429) return "Превышен лимит запросов Z.ai. Подождите 10–30 секунд и повторите.";
      return `Провайдер ИИ вернул ошибку HTTP ${status}. Проверьте ключ, модель и Base URL.`;
  }
}

/** Главная строка ошибки: человеческое объяснение + компактная техдеталь. */
function humanMessage(d: LlmDetails): string {
  const base = d.hint ?? `Провайдер ИИ вернул ошибку HTTP ${d.httpStatus}.`;
  const tech: string[] = [`HTTP ${d.httpStatus}`];
  if (d.providerCode) tech.push(`код Z.ai ${d.providerCode}`);
  return `${base} [${tech.join(", ")}]`;
}

export type CallLlmResult = {
  content: string;
  endpoint: string;
  model: string;
  httpStatus: number;
};

export type CallLlmOptions = {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Тело запроса без поля model — model добавляется автоматически (очищенное). */
  payload: Record<string, unknown>;
  /** Сколько попыток всего (по умолчанию 3: основная + два автоповтора
   *  при 429/5xx/таймауте с паузами 2 и 5 секунд). */
  attempts?: number;
  /** Таймаут одного запроса, мс (по умолчанию 60000). */
  timeoutMs?: number;
};

/** Один вызов {baseUrl}/chat/completions с разбором ошибок и автоповтором. */
export async function callLlm(opts: CallLlmOptions): Promise<CallLlmResult> {
  const endpoint = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const model = sanitizeModel(opts.model);
  const attempts = Math.max(1, opts.attempts ?? 3);
  // 60 секунд: бесплатная модель под нагрузкой может генерировать полный ответ
  // 30–90 секунд; при 30 с чат стабильно падал по таймауту на рабочем ключе.
  const timeoutMs = opts.timeoutMs ?? 60_000;

  // GLM-4.5+ (в том числе бесплатные flash-модели) по умолчанию «думает» перед
  // ответом: размышления съедают лимит max_tokens, и content приходит ПУСТЫМ
  // при HTTP 200 — выглядит как «ИИ не отвечает», хотя ключ рабочий.
  // Рабочий прототип avito-v2 всегда отправлял thinking.type=disabled —
  // повторяем его поведение для всех запросов к Z.ai (функция может
  // переопределить, задав payload.thinking самостоятельно).
  const body: Record<string, unknown> = { ...opts.payload, model };
  if (/z\.ai/i.test(opts.baseUrl) && body.thinking === undefined) {
    body.thinking = { type: "disabled" };
  }

  let lastError: LlmError | null = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.apiKey}`,
          // без User-Agent часть инфраструктуры Z.ai отвечает 1305 на «анонимные» клиенты
          "User-Agent": "avito-assistant/1.0 (supabase-edge-function)",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      lastError = new LlmError(
        `Не удалось соединиться с сервером ИИ (${endpoint}). ${msg} [HTTP 0]`,
        {
          httpStatus: 0,
          model,
          endpoint,
          hint: "Сеть или таймаут при обращении к провайдеру ИИ. Повторите попытку; если повторяется — проверьте Base URL.",
        },
      );
      // Сетевой сбой/таймаут — «переходная» проблема (модель под нагрузкой не
      // успела за отведённое время): пробуем ещё раз, как при 429.
      if (attempt < attempts) {
        await new Promise((r) => setTimeout(r, attempt === 1 ? 2000 : 5000));
        continue;
      }
      throw lastError;
    }

    if (res.ok) {
      const data = (await res.json().catch(() => null)) as
        | { choices?: { message?: { content?: unknown } }[] }
        | null;
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) {
        throw new LlmError("ИИ вернул пустой ответ. Повторите запрос или попробуйте другую модель. [HTTP 200]", {
          httpStatus: res.status,
          model,
          endpoint,
          hint: "Модель ответила без текста. Повторите запрос или выберите другую модель.",
        });
      }
      return { content: content.trim(), endpoint, model, httpStatus: res.status };
    }

    const raw = await res.text().catch(() => "");
    const { code, message } = readProviderError(raw);
    const details: LlmDetails = {
      httpStatus: res.status,
      providerCode: code,
      providerMessage: message,
      model,
      endpoint,
      hint: hintFor(res.status, code, model),
      retried: attempt > 1,
    };
    lastError = new LlmError(humanMessage(details), details);

    // автоповторы — только для «временных» проблем (429 rate limit/перегрузка, 5xx)
    const transient429 =
      res.status === 429 && (!code || code === "1302" || code === "1305");
    const serverBusy = res.status === 500 || res.status === 503;
    if (attempt < attempts && (transient429 || serverBusy)) {
      // первая пауза 2 секунды, вторая подольше — 5 секунд
      await new Promise((r) => setTimeout(r, attempt === 1 ? 2000 : 5000));
      continue;
    }
    throw lastError;
  }

  throw lastError ?? new LlmError("Неизвестная ошибка обращения к ИИ", {
    httpStatus: 0,
    model,
    endpoint,
  });
}

/** LlmError → { status, body } для jsonResponse: структурированный ответ фронтенду. */
export function llmErrorPayload(err: unknown): {
  status: number;
  body: Record<string, unknown>;
} {
  if (err instanceof LlmError) {
    const d = err.details;
    return {
      status: 502,
      body: {
        error: err.message,
        httpStatus: d.httpStatus,
        providerCode: d.providerCode,
        providerMessage: d.providerMessage,
        model: d.model,
        endpoint: d.endpoint,
        hint: d.hint,
        retried: d.retried,
      },
    };
  }
  return {
    status: 500,
    body: { error: err instanceof Error ? err.message : String(err) },
  };
}
