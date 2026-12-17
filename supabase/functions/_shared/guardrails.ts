/*
 * Guardrails ответа ИИ: контакты и ссылки.
 *
 * Проверка намеренно не трогает обычные ответы про товар: цены, размеры,
 * количество и сроки — это короткие числа, они не совпадают с телефонными
 * шаблонами (10–11 цифр / +7 / 8).
 */

export type ReplySafetyCode = "phone" | "email" | "url" | "messenger" | "contact_phrase";

export type ReplySafetyIssue = { code: ReplySafetyCode; reason: string };

export type ReplySafetyResult = { safe: boolean; issues: ReplySafetyIssue[] };

const PHONE_RE = /(?<![\d+])(?:\+7|8|7)[\s()-]*\d{3}[\s()-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)/;
const BARE_PHONE_RE = /(?<!\d)(?:9\d{9}|[78]\d{10})(?!\d)/;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const URL_RE = /\b(?:https?:\/\/|www\.)\S+/i;
const MESSENGER_URL_RE = /\b(?:t\.me|wa\.me|viber\.me|telegram\.me)\//i;
const MESSENGER_RE = /(?<![a-zа-яё])(?:whats\s*app|whatsapp|telegram|телеграм|viber|вайбер|skype|скайп|signal|сигнал)(?![a-zа-яё])/i;
const CONTACT_PHRASE_RE = /(?:позвон[а-яё]*|напиш[а-яё]*\s+в|перейд[её]м\s+в|свяж[а-яё]*\s+(?:со\s+мной|по))/i;

export function checkReplySafety(text: string): ReplySafetyResult {
  const issues: ReplySafetyIssue[] = [];
  if (!text) return { safe: true, issues };

  const add = (code: ReplySafetyCode, reason: string) => {
    if (!issues.some((issue) => issue.code === code)) issues.push({ code, reason });
  };

  if (PHONE_RE.test(text) || BARE_PHONE_RE.test(text)) add("phone", "номер телефона");
  if (EMAIL_RE.test(text)) add("email", "email");
  if (URL_RE.test(text) || MESSENGER_URL_RE.test(text)) add("url", "ссылка");
  if (MESSENGER_RE.test(text)) add("messenger", "название мессенджера");
  if (CONTACT_PHRASE_RE.test(text)) add("contact_phrase", "призыв к контакту");

  return { safe: issues.length === 0, issues };
}

export function replySafetyReason(result: ReplySafetyResult): string {
  const list = result.issues.map((issue) => issue.reason).join(", ");
  return `Ответ ИИ содержал контактные данные или ссылку (${list}). Отправка остановлена: проверьте черновик и ответьте вручную.`;
}
