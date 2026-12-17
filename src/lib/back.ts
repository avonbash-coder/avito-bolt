type BackHandler = () => boolean;

const handlers: BackHandler[] = [];

/** Регистрирует обработчик системной кнопки «Назад». Возвращает функцию отписки. */
export function registerBackHandler(handler: BackHandler): () => void {
  handlers.push(handler);
  return () => {
    const index = handlers.lastIndexOf(handler);
    if (index >= 0) handlers.splice(index, 1);
  };
}

/** Отдаёт «Назад» последнему зарегистрированному экрану. true — событие обработано. */
export function runBackHandlers(): boolean {
  for (let i = handlers.length - 1; i >= 0; i -= 1) {
    try {
      if (handlers[i]()) return true;
    } catch {
      // Сломанный экран не должен блокировать системную кнопку «Назад».
    }
  }
  return false;
}
