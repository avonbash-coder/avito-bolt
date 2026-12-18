export const OPEN_CHAT_EVENT = "avito:open-chat";
const PENDING_CHAT_KEY = "avito-open-chat";

/** Запрос на открытие чата из другого экрана: App переключает вкладку, ChatView забирает id. */
export function requestOpenChat(chatId: string) {
  try {
    sessionStorage.setItem(PENDING_CHAT_KEY, chatId);
  } catch {
    // Приватный режим — остаётся только событие.
  }
  window.dispatchEvent(new Event(OPEN_CHAT_EVENT));
}

export function takePendingChat(): string | null {
  try {
    const chatId = sessionStorage.getItem(PENDING_CHAT_KEY);
    if (chatId) sessionStorage.removeItem(PENDING_CHAT_KEY);
    return chatId;
  } catch {
    return null;
  }
}
