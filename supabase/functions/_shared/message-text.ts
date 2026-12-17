const MAX_MESSAGE_LENGTH = 1000;

/** Убирает Markdown-разметку, которую Авито показал бы покупателю как символы. */
function stripMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*\s*([^*\n]*?)\s*\*\*/g, "$1")
    .replace(/(^|[\s(])__\s*([A-Za-zА-Яа-яЁё][^_\n]*?)\s*__(?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/(^|[\s(])\*\s*([A-Za-zА-Яа-яЁё][^*\n]*?)\s*\*(?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/(^|[\s(])_\s*([A-Za-zА-Яа-яЁё][^_\n]*?)\s*_(?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/~~\s*([^~\n]*?)\s*~~/g, "$1")
    .replace(/`{1,3}\s*([^`\n]*?)\s*`{1,3}/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "");
}

/** Готовит текст сообщения к отправке: без Markdown, не пустой, не длиннее 1000. */
export function prepareMessageText(input: unknown): string {
  const text = stripMarkdown(String(input ?? ""))
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!text) throw new Error("Пустой текст сообщения.");
  if (text.length > MAX_MESSAGE_LENGTH) {
    throw new Error(`Текст сообщения длиннее ${MAX_MESSAGE_LENGTH} символов (${text.length}).`);
  }
  return text;
}
