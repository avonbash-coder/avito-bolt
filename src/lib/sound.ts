// Звук уведомлений через Web Audio API — без аудиофайлов и внешних запросов.
//
// Автовоспроизведение: браузеры держат новый AudioContext в состоянии
// «suspended», пока пользователь не совершит действие на странице. Поэтому
// контекст создаётся один раз и «разблокируется» первым кликом/нажатием
// (одноразовые слушатели ниже). Если разблокировки ещё не было — звук
// просто не прозвучит и не считается ошибкой.

let ctx: AudioContext | null = null;

function getContext(): AudioContext | null {
  try {
    if (!ctx) ctx = new AudioContext();
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    return ctx;
  } catch {
    return null;
  }
}

if (typeof window !== "undefined") {
  const unlock = () => { getContext(); };
  window.addEventListener("pointerdown", unlock, { once: true, passive: true });
  window.addEventListener("keydown", unlock, { once: true, passive: true });
}

function beep(context: AudioContext, frequency: number, start: number, duration = 0.4, volume = 0.2) {
  const osc = context.createOscillator();
  const gain = context.createGain();
  osc.connect(gain);
  gain.connect(context.destination);
  osc.frequency.value = frequency;
  const t = context.currentTime + start;
  gain.gain.setValueAtTime(volume, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + duration);
  osc.start(t);
  osc.stop(t + duration);
}

/** Одиночный сигнал: новое сообщение покупателя. */
export function playNotificationSound() {
  const context = getContext();
  if (!context) return;
  try { beep(context, 880, 0, 0.5); } catch { /* звук не критичен */ }
}

/** Короткая вибрация для уведомления (без повтора). */
export function vibrateNotification() {
  if (typeof navigator !== "undefined" && navigator.vibrate) navigator.vibrate(200);
}

/** Двойной сигнал: ИИ не уверен в ответе, требуется участие продавца. */
export function playEscalationSound() {
  const context = getContext();
  if (!context) return;
  try {
    beep(context, 660, 0, 0.25);
    beep(context, 880, 0.3, 0.4);
  } catch { /* звук не критичен */ }
}
