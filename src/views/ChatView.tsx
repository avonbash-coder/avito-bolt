import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, CheckCheck, ChevronDown, ChevronLeft, Loader2, MoreVertical, Package, Plus, RefreshCw, ScanSearch, Search, Send, Sparkles, StickyNote, Trash2, X } from "lucide-react";
import { supabase, HUB_CHAT_NAME, type Chat, type Message, type Product, type ReplyTemplate, type WaitlistKind } from "@/lib/db";
import { loadChats, loadMessages, saveKnowledge, sendChatMessage, sendSellerMessage, getAutopilot, setAutopilot, syncAvito, AVITO_SYNC_EVENT, scanWaitlist, deleteChat as deleteChatRequest, purgeChat as purgeChatRequest, restoreTrashedChat as restoreTrashedChatRequest, type WaitlistCandidate } from "@/lib/api";
import { playEscalationSound, playNotificationSound, vibrateNotification } from "@/lib/sound";
import { registerBackHandler } from "@/lib/back";
import { OPEN_CHAT_EVENT, takePendingChat } from "@/lib/nav";
import { Button } from "@/components/ui";

const ESCALATION_WORDS = ["брак", "жалоб", "возврат", "скидк", "дешевле", "торг"];

// Старые системные уведомления Авито могли попасть в messages до фикса импорта.
// В превью их не показываем; новые avito-sync не сохраняет.
const SYSTEM_PREVIEW_RE = /подписк[а-яё]*[^.!?]{0,40}api[\s-]+мессенджера/i;

// Внутренний чат вкладки «ИИ» (Z.ai ассистент) — не диалог с покупателем.
// Служебные чаты Авито отсекаются на импорте по API-типам, не по имени.
const SYSTEM_CHAT_NAMES = [HUB_CHAT_NAME.toLowerCase()];

type LastInfo = { text: string; role: string; at: string };

type SendMode = "seller" | "buyer";

/** Время последнего сообщения: сегодня — часы:минуты, вчера — «Вчера», иначе дата. */
function formatTime(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  }
  const yesterday = new Date(now.getTime() - 86400000);
  if (date.toDateString() === yesterday.toDateString()) return "Вчера";
  return date.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
}

/** Время сообщения в диалоге: сегодня — 00:52, вчера — «Вчера 00:52», старше — 17.12 00:52. */
function formatMessageTime(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const time = date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return time;
  const yesterday = new Date(now.getTime() - 86400000);
  if (date.toDateString() === yesterday.toDateString()) return `Вчера ${time}`;
  return `${date.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" })} ${time}`;
}

function ChatThumb({ chat }: { chat: Chat }) {
  const [itemFailed, setItemFailed] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const letter = chat.buyer_name.trim().charAt(0).toUpperCase() || "?";
  return (
    <div className="relative w-14 h-14 shrink-0">
      <div className="w-14 h-14 rounded-[14px] bg-[#2C2C2E] overflow-hidden flex items-center justify-center">
        {chat.item_image_url && !itemFailed ? (
          <img src={chat.item_image_url} alt="" className="w-full h-full object-cover" loading="lazy" onError={() => setItemFailed(true)} />
        ) : (
          <Package className="w-6 h-6 text-[#8E8E93]" />
        )}
      </div>
      <div className="absolute -bottom-1 -right-1 w-6 h-6 rounded-full border-2 border-black bg-[#3A3A3C] overflow-hidden flex items-center justify-center text-[11px] font-semibold text-white">
        {chat.buyer_avatar_url && !avatarFailed ? (
          <img src={chat.buyer_avatar_url} alt="" className="w-full h-full object-cover" loading="lazy" onError={() => setAvatarFailed(true)} />
        ) : (
          letter
        )}
      </div>
    </div>
  );
}

type ScanMeta = { scannedChats: number; candidateChats: number; existingCount: number; aiErrors: number };

function scanCandidateKey(candidate: WaitlistCandidate): string {
  return `${candidate.chatId}:${candidate.desired}`;
}

const KIND_ORDER: WaitlistKind[] = ["waitlist", "deferred", "follow_up"];

const KIND_META: Record<WaitlistKind, { label: string; hint: string; badge: string }> = {
  waitlist: {
    label: "Лист ожидания",
    hint: "Товара сейчас нет, покупатель согласился ждать.",
    badge: "bg-[#2A1B3D] text-[#C084FC]",
  },
  deferred: {
    label: "Отложенная покупка",
    hint: "Покупатель хочет купить, но отложил на потом.",
    badge: "bg-[#1C2A3D] text-[#64B5F6]",
  },
  follow_up: {
    label: "Follow-up",
    hint: "Покупатель вернётся после замеров или раздумий.",
    badge: "bg-[#2C2C2E] text-[#8E8E93]",
  },
};

function candidateKind(candidate: WaitlistCandidate): WaitlistKind {
  return candidate.kind && KIND_META[candidate.kind] ? candidate.kind : "waitlist";
}

function ScanCandidateCard({
  candidate, isAdded, adding, onAdd, onSkip, onOpenChat,
}: {
  candidate: WaitlistCandidate;
  isAdded: boolean;
  adding: boolean;
  onAdd: () => void;
  onSkip: () => void;
  onOpenChat: () => void;
}) {
  const kind = candidateKind(candidate);
  const meta = KIND_META[kind];
  return (
    <div className="rounded-2xl bg-[#2C2C2E] p-3 space-y-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold text-white text-sm truncate">{candidate.buyerName}</p>
          <p className="text-xs text-[#8E8E93] truncate">{candidate.product || "Товар не определён"}</p>
        </div>
        <span className="text-[10px] text-[#8E8E93] shrink-0">уверенность {Math.round(candidate.confidence * 100)}%</span>
      </div>
      <span className={`inline-flex text-[10px] px-2 py-0.5 rounded-full ${meta.badge}`}>{meta.label}</span>
      {candidate.desired && (
        <p className="text-xs text-[#8E8E93]"><span className="text-white">Нужно:</span> {candidate.desired}</p>
      )}
      {candidate.quote && (
        <div className="rounded-xl bg-[#1C1C1E] p-2.5">
          <p className="text-[10px] uppercase tracking-wide text-[#8E8E93]">Фраза покупателя</p>
          <p className="text-xs text-white/90 mt-1 whitespace-pre-wrap">«{candidate.quote}»</p>
        </div>
      )}
      {candidate.reason && (
        <p className="text-xs text-[#C084FC]"><span className="text-[#8E8E93]">Почему:</span> {candidate.reason}</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {candidate.alreadyExists ? (
          <span className="px-4 py-2 rounded-full text-sm bg-[#0F2B1D] text-[#00D26A]">Уже в листе</span>
        ) : isAdded ? (
          <span className="px-4 py-2 rounded-full text-sm bg-[#0F2B1D] text-[#00D26A] flex items-center gap-1.5">
            <Check className="w-4 h-4" /> Добавлено
          </span>
        ) : (
          <Button variant="primary" onClick={onAdd} disabled={adding}>
            {adding ? "Добавляю…" : "Добавить"}
          </Button>
        )}
        {!candidate.alreadyExists && !isAdded && (
          <Button variant="secondary" onClick={onSkip}>Пропустить</Button>
        )}
        {candidate.chatId && (
          <button type="button" onClick={onOpenChat}
            className="text-xs text-[#A855F7] underline px-1 py-2">
            Открыть чат в приложении
          </button>
        )}
      </div>
    </div>
  );
}

function ScanWaitlistSheet({
  open, days, onDays, scanning, error, candidates, meta, added, addingKey,
  onScan, onAdd, onSkip, onOpenChat, onClose,
}: {
  open: boolean;
  days: 7 | 30;
  onDays: (days: 7 | 30) => void;
  scanning: boolean;
  error: string;
  candidates: WaitlistCandidate[];
  meta: ScanMeta | null;
  added: Set<string>;
  addingKey: string | null;
  onScan: () => void;
  onAdd: (candidate: WaitlistCandidate) => void;
  onSkip: (candidate: WaitlistCandidate) => void;
  onOpenChat: (chatId: string) => void;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-end sm:items-center justify-center p-3" onClick={onClose}>
      <div
        className="w-full max-w-md max-h-[88vh] overflow-y-auto rounded-3xl bg-[#1C1C1E] border border-[#2C2C2E] p-4 space-y-4"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-lg font-semibold text-white flex items-center gap-2">
              <ScanSearch className="w-5 h-5 text-[#A855F7]" /> Сканировать чаты
            </p>
            <p className="text-xs text-[#8E8E93] mt-1">
              Найду лист ожидания, отложенные покупки и follow-up по уже загруженным чатам. Покупателям ничего не отправляется.
            </p>
          </div>
          <button onClick={onClose} aria-label="Закрыть" title="Закрыть" className="text-[#8E8E93] hover:text-white shrink-0">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex gap-2">
          {[7, 30].map((value) => (
            <button
              key={value}
              type="button"
              disabled={scanning}
              onClick={() => onDays(value as 7 | 30)}
              className={`px-4 py-1.5 rounded-full text-sm transition-colors disabled:opacity-50 ${days === value ? "bg-[#A855F7] text-white font-medium" : "bg-[#2C2C2E] text-[#8E8E93]"}`}
            >
              {value} дней
            </button>
          ))}
        </div>

        <Button variant="primary" onClick={onScan} disabled={scanning} className="w-full">
          {scanning ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <ScanSearch className="w-4 h-4 inline mr-2" />}
          {scanning ? "Сканирую…" : "Начать сканирование"}
        </Button>

        {error && <p className="rounded-xl bg-[#3A1C1C] text-[#FF6B5E] p-3 text-sm">{error}</p>}
        {scanning && <p className="text-xs text-[#8E8E93] text-center">Это может занять до минуты — не закрывайте приложение.</p>}

        {meta && (
          <p className="text-xs text-[#8E8E93]">
            Проверено чатов: {meta.scannedChats} · кандидатов: {meta.candidateChats}
            {meta.existingCount ? ` · уже в листе: ${meta.existingCount}` : ""}
            {meta.aiErrors ? ` · ошибок ИИ: ${meta.aiErrors}` : ""}
          </p>
        )}

        {!scanning && meta && candidates.length === 0 && (
          <p className="rounded-xl bg-[#2C2C2E] p-3 text-sm text-[#8E8E93] text-center">Новых заявок не найдено.</p>
        )}

        {KIND_ORDER.map((kind) => {
          const group = candidates.filter((candidate) => candidateKind(candidate) === kind);
          if (!group.length) return null;
          const meta = KIND_META[kind];
          return (
            <section key={kind} className="space-y-2">
              <div className="flex items-baseline justify-between gap-2 pt-1">
                <p className="text-sm font-semibold text-white">{meta.label}</p>
                <span className="text-[10px] text-[#8E8E93]">{group.length}</span>
              </div>
              <p className="text-[11px] text-[#8E8E93] -mt-1">{meta.hint}</p>
              {group.map((candidate) => {
                const key = scanCandidateKey(candidate);
                return (
                  <ScanCandidateCard
                    key={key}
                    candidate={candidate}
                    isAdded={added.has(key)}
                    adding={addingKey === key}
                    onAdd={() => onAdd(candidate)}
                    onSkip={() => onSkip(candidate)}
                    onOpenChat={() => onOpenChat(candidate.chatId)}
                  />
                );
              })}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function ChatView() {
  const [chats, setChats] = useState<Chat[]>([]);
  const chatsRef = useRef<Chat[]>([]);
  const syncedChatsRef = useRef<Set<string>>(new Set());
  const [lastByChat, setLastByChat] = useState<Record<string, LastInfo>>({});
  const [products, setProducts] = useState<Product[]>([]);
  const [templates, setTemplates] = useState<ReplyTemplate[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeChat, setActiveChat] = useState<Chat | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [inputFocused, setInputFocused] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [teachPair, setTeachPair] = useState<{ question: string; answer: string } | null>(null);
  const [teachSaving, setTeachSaving] = useState(false);
  const [teachDone, setTeachDone] = useState("");
  const [escalatedNow, setEscalatedNow] = useState(false);
  const [mode, setMode] = useState<SendMode>("seller");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "unread">("all");
  const [menuOpen, setMenuOpen] = useState(false);
  // Автопилот ИИ (пункт 6.3): null — ещё не загрузили. Выключенный автопилот —
  // ответы ИИ остаются черновиками и не уходят покупателям в Авито.
  const [autopilot, setAutopilotState] = useState<boolean | null>(null);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanDays, setScanDays] = useState<7 | 30>(30);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState("");
  const [scanCandidates, setScanCandidates] = useState<WaitlistCandidate[]>([]);
  const [scanMeta, setScanMeta] = useState<ScanMeta | null>(null);
  const [scanAdded, setScanAdded] = useState<Set<string>>(new Set());
  const [scanAddingKey, setScanAddingKey] = useState<string | null>(null);
  const [hideDrafts, setHideDrafts] = useState(false);
  const [editingDraftId, setEditingDraftId] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Диалоги + последние сообщения по каждому чату (реальные данные из базы).
  const refresh = useCallback(async () => {
    setChats(await loadChats());
    const { data } = await supabase
      .from("messages")
      .select("chat_id, role, text, created_at")
      .order("created_at", { ascending: false })
      .limit(600);
    const map: Record<string, LastInfo> = {};
    for (const row of (data ?? []) as Array<{ chat_id: string; role: string; text: string; created_at: string }>) {
      if (SYSTEM_PREVIEW_RE.test(row.text)) continue;
      if (!map[row.chat_id]) map[row.chat_id] = { text: row.text, role: row.role, at: row.created_at };
    }
    setLastByChat(map);
  }, []);

  useEffect(() => {
    void refresh();
    supabase.from("products").select("*").order("name").then(({ data }) => setProducts(data ?? []));
    supabase.from("reply_templates").select("*").order("created_at").then(({ data }) => setTemplates(data ?? []));
  }, [refresh]);

  useEffect(() => { chatsRef.current = chats; }, [chats]);

  // Страховка на случай, если Realtime не доставил событие: после каждого
  // успешного автосинка перечитываем список и открытый диалог.
  useEffect(() => {
    const onSync = () => {
      void refresh();
      if (activeId) {
        void loadMessages(activeId)
          .then(setMessages)
          .catch((e) => setError(e instanceof Error ? e.message : "Не удалось загрузить сообщения"));
      }
    };
    window.addEventListener(AVITO_SYNC_EVENT, onSync);
    return () => window.removeEventListener(AVITO_SYNC_EVENT, onSync);
  }, [refresh, activeId]);

  // Автосинк живёт в App.tsx. Здесь только перечитываем список, когда
  // avito-sync обновил chats (Realtime), с небольшой задержкой.
  useEffect(() => {
    let timer: number | undefined;
    const channel = supabase
      .channel("chats-list")
      .on("postgres_changes", { event: "*", schema: "public", table: "chats" }, () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => { void refresh(); }, 400);
      })
      .subscribe();
    return () => {
      window.clearTimeout(timer);
      void supabase.removeChannel(channel);
    };
  }, [refresh]);

  // Тумблер автопилота хранится в настройках (settings.autopilot_enabled),
  // читаем при открытии вкладки «Чаты».
  useEffect(() => {
    getAutopilot()
      .then((r) => setAutopilotState(r.autopilot))
      .catch(() => setAutopilotState(null));
  }, []);

  /** Переключение автопилота (пункт 6.3): «Остановить автопилот» — ответы
   *  ИИ сохраняются черновиками и не уходят покупателям в Авито. */
  async function toggleAutopilot() {
    if (autopilot === null) return;
    const next = !autopilot;
    setAutopilotState(next); // мгновенная обратная связь, откат при ошибке
    try {
      const r = await setAutopilot(next);
      setAutopilotState(r.autopilot);
    } catch (e) {
      setAutopilotState(!next);
      setError(e instanceof Error ? e.message : "Не удалось переключить автопилот");
    }
  }

  // Открытый диалог: загрузка сообщений + живая подписка на новые.
  useEffect(() => {
    if (!activeId) return;
    loadMessages(activeId).then(setMessages).catch((e) => setError(e instanceof Error ? e.message : "Не удалось загрузить сообщения"));
    const channel = supabase.channel(`chat-${activeId}`).on("postgres_changes", { event: "INSERT", schema: "public", table: "messages", filter: `chat_id=eq.${activeId}` }, (payload) => {
      const item = payload.new as Message;
      setMessages((prev) => (prev.some((row) => row.id === item.id) ? prev : [...prev, item]));
      setLastByChat((prev) => ({ ...prev, [activeId]: { text: item.text, role: item.role, at: item.created_at } }));
      if (item.role === "buyer") {
        void supabase.from("chats").update({ needs_attention: true }).eq("id", activeId);
        playNotificationSound();
        vibrateNotification();
      }
    }).subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [activeId]);

  useEffect(() => {
    if (!activeId) return;
    const beat = () => {
      void supabase.from("chats").update({ seller_active_at: new Date().toISOString() }).eq("id", activeId);
    };
    beat();
    const timer = window.setInterval(beat, 30_000);
    return () => window.clearInterval(timer);
  }, [activeId]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages, hideDrafts]);

  // Поле ввода растёт под текст, как в Авито, и не обрезает длинную строку.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }, [input, activeId]);

  const openChat = useCallback((id: string) => {
    setActiveId(id);
    setMessages([]);
    const chat = chatsRef.current.find((item) => item.id === id);
    if (chat) {
      setActiveChat(null);
    } else {
      // Чат из корзины: в списке его нет, но переписку можно перечитать.
      void supabase.from("chats").select("*").eq("id", id).maybeSingle()
        .then(({ data }) => {
          if (!data) return;
          setActiveChat(data as Chat);
          if (data.avito_chat_id) setMode("seller");
        })
        .catch(() => undefined);
    }
    if (chat?.avito_chat_id) setMode("seller");
    if (chat?.avito_chat_id && !syncedChatsRef.current.has(id)) {
      syncedChatsRef.current.add(id);
      void syncAvito(chat.avito_chat_id)
        .then(() => loadMessages(id))
        .then(setMessages)
        .catch(() => { syncedChatsRef.current.delete(id); });
    }
    setInput("");
    setTeachPair(null);
    setError("");
    setMenuOpen(false);
    setTeachDone("");
    setEscalatedNow(false);
    setHideDrafts(false);
  }, []);

  // Переход из «Листа ожидания»: App переключает вкладку, ChatView забирает chatId.
  useEffect(() => {
    const openPending = () => {
      const id = takePendingChat();
      if (id) openChat(id);
    };
    openPending();
    window.addEventListener(OPEN_CHAT_EVENT, openPending);
    return () => window.removeEventListener(OPEN_CHAT_EVENT, openPending);
  }, [openChat]);

  const backToList = useCallback(() => {
    setActiveId(null);
    setActiveChat(null);
    setMessages([]);
    void refresh();
  }, [refresh]);

  // Android «Назад» в открытом диалоге возвращает к списку чатов, а не из вкладки.
  useEffect(() => {
    if (!activeId) return;
    return registerBackHandler(() => {
      backToList();
      return true;
    });
  }, [activeId, backToList]);

  async function newChat() {
    const { data } = await supabase.from("chats").insert({ buyer_name: "Новый покупатель", product_id: products[0]?.id ?? null }).select().maybeSingle();
    if (data) {
      await refresh();
      openChat(data.id);
    }
  }

  function openScan() {
    setScanOpen(true);
    setScanError("");
    setScanCandidates([]);
    setScanMeta(null);
    setScanAdded(new Set());
  }

  async function runScan() {
    setScanning(true);
    setScanError("");
    setScanCandidates([]);
    setScanMeta(null);
    setScanAdded(new Set());
    try {
      const result = await scanWaitlist(scanDays);
      setScanCandidates(result.candidates);
      setScanMeta({
        scannedChats: result.scannedChats,
        candidateChats: result.candidateChats,
        existingCount: result.existingCount,
        aiErrors: result.aiErrors,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : "Не удалось просканировать чаты";
      setScanError(message.includes("504")
        ? "Сканирование заняло слишком много времени. Попробуйте 7 дней или повторите позже."
        : message);
    } finally {
      setScanning(false);
    }
  }

  async function addScanCandidate(candidate: WaitlistCandidate) {
    const key = scanCandidateKey(candidate);
    setScanAddingKey(key);
    setScanError("");
    try {
      const kind = candidateKind(candidate);
      const note = [
        "Найдено сканированием чатов.",
        `Тип: ${KIND_META[kind].label}`,
        candidate.product ? `Товар: ${candidate.product}` : "",
        candidate.quote ? `Фраза покупателя: «${candidate.quote}»` : "",
        candidate.reason ? `Почему: ${candidate.reason}` : "",
      ].filter(Boolean).join("\n");
      const { error: insertError } = await supabase.from("waitlist").insert({
        name: candidate.buyerName,
        contact: "",
        chat_id: candidate.chatId,
        kind,
        product_id: candidate.productId,
        desired: candidate.desired,
        note,
        status: "waiting",
      });
      if (insertError) throw new Error(insertError.message);
      setScanAdded((prev) => new Set(prev).add(key));
    } catch (e) {
      setScanError(e instanceof Error ? e.message : "Не удалось добавить в лист ожидания");
    } finally {
      setScanAddingKey(null);
    }
  }

  function skipScanCandidate(candidate: WaitlistCandidate) {
    const key = scanCandidateKey(candidate);
    setScanCandidates((prev) => prev.filter((item) => scanCandidateKey(item) !== key));
  }

  // Отправка зависит от выбранного режима:
  //  - «Я отвечаю» — ручной ответ продавца уходит НАСТОЯЩИМ сообщением в
  //    Авито (пункт 6.1): Edge-функция avito-api отправляет его методом
  //    /messenger/v1, пишет messages (role 'seller', avito_message_id,
  //    status 'sent') и гасит needs_attention. При ошибке текст
  //    ВОЗВРАЩАЕТСЯ в поле ввода — ничего не теряется. После успешного
  //    ответа показывается карточка «✨ Обучить ИИ этому ответу?».
  //  - «Покупатель (тест)» — сообщение от имени покупателя: отвечает ИИ
  //    (Edge-функция ai-chat); при эскалации — звук и предупреждение.
  //    Ответ ИИ может уйти покупателю в Авито (автопилот включён) или
  //    сохраниться черновиком (выключен/тихие часы/лимит/стоп-слово).
  async function send() {
    if (!activeId || !input.trim() || sending) return;
    const text = input.trim();
    setInput("");
    setSending(true);
    setError("");
    setTeachDone("");
    try {
      if (mode === "seller") {
        const result = await sendSellerMessage(activeId, text, editingDraftId ?? undefined);
        setEditingDraftId(null);
        const lastBuyer = messages.filter((m) => m.role === "buyer").slice(-1)[0]?.text ?? "";
        setMessages(await loadMessages(activeId));
        await refresh();
        if (lastBuyer) setTeachPair({ question: lastBuyer, answer: text });
        if (result.pending) {
          setError("Сообщение уже отправляется. Дождитесь результата.");
        } else if (!result.sent && !result.local) {
          setError("Сообщение записано в базу, но в Авито не ушло (нет привязки чата). Проверьте чат в Авито.");
        }
      } else {
        try {
          const result = await sendChatMessage(activeId, text, true);
          if (result.escalated) {
            setEscalatedNow(true);
            playEscalationSound();
            vibrateNotification();
          }
          if (result.sendError) setError(result.sendError);
          setMessages(await loadMessages(activeId));
          await refresh();
        } catch (e) {
          // 429/ошибки: черновик и сообщение покупателя уже сохранены на
          // сервере — перезагружаем историю, чтобы они были видны.
          setMessages(await loadMessages(activeId));
          await refresh();
          throw e;
        }
      }
    } catch (e) {
      // Пункт 6.1: текст не теряется — возвращаем его в поле ввода.
      setInput(text);
      setError(e instanceof Error ? e.message : "Ошибка отправки");
    } finally {
      setSending(false);
    }
  }

  async function sync() {
    setSyncing(true);
    setError("");
    setMenuOpen(false);
    try {
      await syncAvito();
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Ошибка синхронизации Авито");
    } finally {
      setSyncing(false);
    }
  }

  async function addTemplate() {
    setMenuOpen(false);
    const title = window.prompt("Название шаблона");
    if (!title?.trim()) return;
    const body = window.prompt("Текст быстрого ответа");
    if (!body?.trim()) return;
    const { data, error: insertError } = await supabase.from("reply_templates").insert({ title: title.trim(), body: body.trim() }).select().maybeSingle();
    if (insertError) { setError(insertError.message); return; }
    if (data) setTemplates((prev) => [...prev, data as ReplyTemplate]);
  }

  async function renameChat(current: Chat, value: string) {
    const name = value.trim();
    if (!name || name === current.buyer_name) return;
    await supabase.from("chats").update({ buyer_name: name }).eq("id", current.id);
    void refresh();
  }

  async function changeStatus(current: Chat, status: string) {
    await supabase.from("chats").update({ status: status as Chat["status"], needs_attention: false }).eq("id", current.id);
    void refresh();
  }

  async function deleteChat(current: Chat) {
    if (!window.confirm("Переместить диалог в корзину? Сообщения и связанные лиды сохранятся, чат можно будет вернуть. В Авито переписка останется.")) return;
    setError("");
    try {
      const result = await deleteChatRequest(current.id);
      if (result.data?.deleted === false) {
        setError(result.data.reason === "not_found" ? "Чат не найден." : "Не удалось переместить чат в корзину.");
        return;
      }
      setActiveId(null);
      void refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось переместить чат в корзину");
    }
  }

  // Сохранение пары «вопрос — ответ» в базу знаний: только через Edge-функцию
  // ai-tools (task=saveKnowledge) с заголовком X-App-Secret — браузер в
  // knowledge_items напрямую не пишет. Товар подставляется на сервере из чата.
  async function saveLearned() {
    if (!teachPair || !activeId || teachSaving) return;
    setTeachSaving(true);
    setError("");
    try {
      await saveKnowledge(activeId, teachPair.question, teachPair.answer);
      setTeachPair(null);
      setTeachDone("Сохранено в базу знаний — ИИ будет опираться на этот ответ в будущих диалогах.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось сохранить в базу знаний");
    } finally {
      setTeachSaving(false);
    }
  }

  const current = chats.find((chat) => chat.id === activeId) ?? (activeChat?.id === activeId ? activeChat : null);

  async function restoreCurrentChat() {
    if (!current) return;
    setError("");
    try {
      const result = await restoreTrashedChatRequest(current.id);
      if (result.data?.restored === false) {
        setError("Чат уже вернули или он не найден.");
        return;
      }
      setActiveChat(null);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось вернуть чат");
    }
  }

  async function purgeCurrentChat() {
    if (!current) return;
    if (!window.confirm(`Удалить чат с «${current.buyer_name}» навсегда? Сообщения и связанные лиды удалятся из базы.`)) return;
    setError("");
    try {
      const result = await purgeChatRequest(current.id);
      if (result.data?.purged === false) {
        setError("Чат не найден.");
        return;
      }
      backToList();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось удалить чат навсегда");
    }
  }
  // Старый импорт и повторная синхронизация могли оставить две копии одного
  // сообщения: assistant/draft и seller/sent. Показываем только sent.
  const dedupedMessages = (() => {
    const byKey = new Map<string, Message>();
    for (const message of messages) {
      const key = `${message.role === "buyer" ? "in" : "out"}:${message.text.trim().toLowerCase()}:${message.created_at}`;
      const previous = byKey.get(key);
      if (!previous || (previous.status !== "sent" && message.status === "sent")) byKey.set(key, message);
    }
    return [...byKey.values()];
  })();
  // Если после черновика уже есть реальное отправленное сообщение, черновик
  // устарел: продавец ответил вручную, возможно другим текстом.
  const lastSentAt = dedupedMessages.reduce(
    (latest, message) => message.role !== "buyer" && message.status === "sent"
      ? Math.max(latest, Date.parse(message.created_at) || 0)
      : latest,
    0,
  );
  const isStaleDraft = (message: Message) =>
    message.status === "draft" && lastSentAt > 0 && (Date.parse(message.created_at) || 0) < lastSentAt;
  const visibleDrafts = dedupedMessages.filter((message) => message.status === "draft" && !isStaleDraft(message));
  const draftCount = visibleDrafts.length;
  const visibleMessages = dedupedMessages.filter((message) =>
    !isStaleDraft(message) && (!hideDrafts || message.status !== "draft")
  );

  // Диалоги: без внутреннего чата ИИ, фильтр и поиск по имени/товару/сообщению.
  const visibleChats = useMemo(() => {
    const q = query.trim().toLowerCase();
    return chats.filter((chat) => {
      if (SYSTEM_CHAT_NAMES.includes(chat.buyer_name.trim().toLowerCase())) return false;
      if (filter === "unread" && !chat.needs_attention && (chat.unread_count ?? 0) <= 0) return false;
      if (!q) return true;
      const product = chat.product_id ? products.find((p) => p.id === chat.product_id) : undefined;
      const hay = [
        chat.buyer_name,
        chat.item_title ?? "",
        chat.last_message_text ?? "",
        product?.name ?? "",
        lastByChat[chat.id]?.text ?? "",
      ].join(" ").toLowerCase();
      return hay.includes(q);
    });
  }, [chats, filter, query, products, lastByChat]);

  // Предупреждение «ИИ не уверен»: триггер-слова в сообщениях покупателя,
  // низкая уверенность последнего ответа ИИ (ставит ai-chat) или свежая
  // эскалация от последней отправки.
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const lowConfidence = lastAssistant?.confidence != null && Number(lastAssistant.confidence) < 0.7;
  const buyerTrigger = messages.some((message) => message.role === "buyer" && ESCALATION_WORDS.some((word) => message.text.toLowerCase().includes(word)));
  const escalated = buyerTrigger || lowConfidence || escalatedNow;

  // ============ Список диалогов ============
  // Список остаётся смонтированным под полноэкранным диалогом, чтобы
  // прокрутка не сбрасывалась при открытии чата и возврате.
  const listView = (
    <div className="space-y-3">
        {/* Верхняя строка: поиск по сообщениям + обновление из Авито + меню */}
        <div className="flex items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[#8E8E93]" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Поиск по сообщениям"
              className="w-full rounded-xl bg-[#242426] pl-9 pr-3 py-2.5 text-sm text-white outline-none placeholder:text-[#8E8E93] focus:ring-2 focus:ring-[#A855F7]/40" />
          </div>
          <button onClick={() => void sync()} disabled={syncing} title="Загрузить из Авито" aria-label="Загрузить из Авито"
            className="w-[42px] h-[42px] shrink-0 rounded-full bg-[#242426] flex items-center justify-center text-white disabled:opacity-50">
            {syncing ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
          </button>
          <button onClick={openScan} title="Сканировать чаты" aria-label="Сканировать чаты"
            className="w-[42px] h-[42px] shrink-0 rounded-full bg-[#2A1B3D] flex items-center justify-center text-[#A855F7]">
            <ScanSearch className="w-4 h-4" />
          </button>
          <div className="relative shrink-0">
            <button onClick={() => setMenuOpen((v) => !v)} title="Ещё" aria-label="Ещё"
              className="w-[42px] h-[42px] rounded-full bg-[#242426] flex items-center justify-center text-white">
              <MoreVertical className="w-5 h-5" />
            </button>
            {menuOpen && (
              <>
                <div className="fixed inset-0 z-20" onClick={() => setMenuOpen(false)} />
                <div className="absolute right-0 top-full mt-2 z-30 w-56 bg-[#1C1C1E] border border-[#2C2C2E] rounded-2xl py-1.5 shadow-2xl">
                  <button onClick={() => void sync()} className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-white hover:bg-[#2C2C2E]">
                    <RefreshCw className="w-4 h-4 text-[#8E8E93]" />Загрузить из Авито
                  </button>
                  <button onClick={() => { setMenuOpen(false); openScan(); }} className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-white hover:bg-[#2C2C2E]">
                    <ScanSearch className="w-4 h-4 text-[#8E8E93]" />Сканировать чаты
                  </button>
                  <button onClick={() => void newChat()} className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-white hover:bg-[#2C2C2E]">
                    <Plus className="w-4 h-4 text-[#8E8E93]" />Новый диалог
                  </button>
                  <button onClick={() => void addTemplate()} className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-white hover:bg-[#2C2C2E]">
                    <StickyNote className="w-4 h-4 text-[#8E8E93]" />Добавить шаблон
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Фильтры: «Все» активная — светлый фон и чёрный текст */}
        <div className="flex gap-2">
          <button onClick={() => setFilter("all")}
            className={`px-4 py-1.5 rounded-full text-sm transition-colors ${filter === "all" ? "bg-[#E9E9EB] text-black font-medium" : "bg-[#1C1C1E] text-white"}`}>
            Все
          </button>
          <button onClick={() => setFilter("unread")}
            className={`px-4 py-1.5 rounded-full text-sm transition-colors ${filter === "unread" ? "bg-[#E9E9EB] text-black font-medium" : "bg-[#1C1C1E] text-white"}`}>
            Непрочитанные
          </button>
        </div>

        {error && <p className="rounded-xl bg-[#3A1C1C] text-[#FF6B5E] p-3 text-sm">{error}</p>}

        {/* Список диалогов: реальные chats + messages, полноширинная колонка */}
        <div className="w-full min-w-0">
          {visibleChats.length ? visibleChats.map((chat) => {
            const product = chat.product_id ? products.find((p) => p.id === chat.product_id) : undefined;
            const last = lastByChat[chat.id];
            const itemTitle = chat.item_title || product?.name || "";
            const price = chat.price ?? product?.base_price ?? null;
            const storedPreview = chat.last_message_text && !SYSTEM_PREVIEW_RE.test(chat.last_message_text)
              ? chat.last_message_text
              : "";
            const lastText = storedPreview || last?.text || "Нет сообщений";
            const time = formatTime(
              storedPreview
                ? chat.last_message_at ?? last?.at
                : last?.at ?? chat.last_message_at,
            );
            const isOut = last?.role === "assistant" || last?.role === "seller";
            const unread = Boolean(chat.needs_attention) || (chat.unread_count ?? 0) > 0;
            const read = chat.last_message_read === true;
            return (
              <button key={chat.id} onClick={() => openChat(chat.id)}
                className="w-full min-w-0 flex items-center gap-3 px-2 py-3 rounded-2xl hover:bg-[#1C1C1E] transition-colors text-left">
                <ChatThumb chat={chat} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span className="text-base text-white truncate font-bold">{chat.buyer_name}</span>
                      {chat.buyer_online && <span className="w-2 h-2 rounded-full bg-[#00D26A] shrink-0" title="Онлайн" />}
                    </span>
                    <span className="text-xs text-[#8E8E93] shrink-0 flex items-center gap-1.5">
                      {time}
                      {unread ? (
                        <span className="w-2 h-2 rounded-full bg-[#A855F7]" title="Есть непрочитанное" />
                      ) : isOut ? (
                        read
                          ? <CheckCheck className="w-4 h-4 text-[#0A84FF]" aria-label="Прочитано" />
                          : <Check className="w-4 h-4 text-[#0A84FF]" aria-label="Отправлено" />
                      ) : null}
                    </span>
                  </div>
                  {(itemTitle || price != null) && (
                    <div className="flex items-center gap-1.5 mt-0.5 min-w-0 text-[13px] text-[#8E8E93]">
                      {itemTitle && <span className="truncate">{itemTitle}</span>}
                      {price != null && (
                        <span className="shrink-0">
                          {itemTitle ? "· " : ""}{Number(price).toLocaleString("ru-RU")} ₽
                        </span>
                      )}
                    </div>
                  )}
                  <p className={`text-sm truncate mt-0.5 ${unread ? "text-white" : "text-[#8E8E93]"}`}>{lastText}</p>
                </div>
              </button>
            );
          }) : (
            <div className="bg-[#1C1C1E] rounded-2xl py-14 px-6 text-center text-[#8E8E93] text-sm">
              {chats.length === 0
                ? "Пока нет сообщений. Загрузите диалоги из Авито — иконка ⟳ сверху."
                : filter === "unread"
                  ? "Нет диалогов, требующих ответа."
                  : `Ничего не найдено по запросу «${query.trim()}».`}
            </div>
          )}
        </div>
        <ScanWaitlistSheet
          open={scanOpen}
          days={scanDays}
          onDays={setScanDays}
          scanning={scanning}
          error={scanError}
          candidates={scanCandidates}
          meta={scanMeta}
          added={scanAdded}
          addingKey={scanAddingKey}
          onScan={() => void runScan()}
          onAdd={(candidate) => void addScanCandidate(candidate)}
          onSkip={skipScanCandidate}
          onOpenChat={(chatId) => { setScanOpen(false); openChat(chatId); }}
          onClose={() => setScanOpen(false)}
        />
      </div>
  );

  if (!current) return <>{listView}</>;

  // ============ Открытый диалог: на всю ширину ============
  const currentProduct = current.product_id ? products.find((p) => p.id === current.product_id) : undefined;
  const headerTitle = current.item_title || currentProduct?.name || "";
  const headerPrice = current.price ?? currentProduct?.base_price ?? null;
  const headerImage = current.item_image_url || null;
  const detailView = (
    <div
      className="fixed inset-0 z-50 mx-auto flex w-full max-w-md flex-col bg-black"
      style={{ paddingTop: "var(--safe-top)", paddingBottom: "var(--safe-bottom)" }}
    >
      <div className="flex items-center gap-2 px-3 pt-2 pb-1 shrink-0">
        <button onClick={backToList} aria-label="Назад" title="Назад"
          className="w-9 h-9 rounded-full flex items-center justify-center text-white hover:bg-[#2C2C2E] shrink-0">
          <ChevronLeft className="w-5 h-5" />
        </button>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1 min-w-0">
            <input key={current.id} defaultValue={current.buyer_name} onBlur={(e) => void renameChat(current, e.target.value)}
              className="min-w-0 flex-1 text-lg font-bold text-white bg-transparent outline-none border-b border-transparent focus:border-[#A855F7]" />
            <ChevronDown className="w-4 h-4 text-[#8E8E93] shrink-0" />
          </div>
          <p className="text-xs text-[#8E8E93]">{current.buyer_online ? "В сети" : "Покупатель"}</p>
        </div>
        <select value={current.status} onChange={(e) => void changeStatus(current, e.target.value)} className="field w-auto text-[11px] px-2 py-1" title="Статус диалога">
          <option value="active">Активный</option>
          <option value="lead">Лид</option>
          <option value="closed">Закрыт</option>
        </select>
        <button onClick={() => void deleteChat(current)} className="text-[#8E8E93] hover:text-[#FF3B30] shrink-0" title="Переместить в корзину" aria-label="Переместить в корзину">
          <Trash2 className="w-4 h-4" />
        </button>
      </div>

      {(headerTitle || headerPrice != null) && (
        <div className={`overflow-hidden transition-all duration-200 ${inputFocused ? "max-h-0 opacity-0" : "max-h-24 opacity-100"}`}>
          <div className="mx-3 my-2 flex items-center gap-3 rounded-xl bg-[#1C1C1E] p-2.5 shrink-0">
            {headerImage ? (
              <img src={headerImage} alt="" className="w-12 h-12 rounded-lg object-cover shrink-0" />
            ) : (
              <div className="w-12 h-12 rounded-lg bg-[#2C2C2E] shrink-0" />
            )}
            <div className="min-w-0">
              {headerTitle && <p className="text-sm text-white line-clamp-2">{headerTitle}</p>}
              {headerPrice != null && <p className="text-[13px] text-[#8E8E93] mt-0.5">{Number(headerPrice).toLocaleString("ru-RU")} ₽</p>}
            </div>
          </div>
        </div>
      )}

      {current.deleted_at && (
        <div className="mx-3 my-2 flex items-center justify-between gap-2 rounded-xl bg-[#2C2C2E] px-3 py-2 text-xs shrink-0">
          <span className="text-[#8E8E93]">Чат в корзине</span>
          <div className="flex items-center gap-3">
            <button onClick={() => void restoreCurrentChat()} className="text-[#A855F7]">Вернуть</button>
            <button onClick={() => void purgeCurrentChat()} className="text-[#FF6B5E]">Удалить навсегда</button>
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 space-y-2">
        {draftCount > 0 && (
          <div className="flex items-center justify-between gap-2 px-1 pb-1 text-[11px] text-[#8E8E93]">
            <span>Черновики ИИ: {draftCount}. Покупателю не отправлены.</span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={() => {
                  const draft = visibleDrafts[0];
                  if (!draft) return;
                  setInput(draft.text);
                  setEditingDraftId(draft.id);
                  inputRef.current?.focus();
                }}
                className="text-[#A855F7]"
              >
                Редактировать
              </button>
              <button onClick={() => setHideDrafts((value) => !value)} className="text-[#A855F7]">
                {hideDrafts ? "Показать" : "Скрыть"}
              </button>
            </div>
          </div>
        )}
        {visibleMessages.map((message) => (
          <div key={message.id} className={`flex ${message.role === "buyer" ? "justify-start" : "justify-end"}`}>
            <div className={`max-w-[75%] rounded-2xl px-3.5 py-2.5 text-sm whitespace-pre-wrap break-words ${message.role === "buyer" ? "bg-[#1C1C1E] text-white rounded-bl-sm" : "bg-[#A855F7] text-white rounded-br-sm"}`}>
              {message.text}
              <span className={`block text-[10px] mt-1 ${message.role === "buyer" ? "text-[#8E8E93]" : "text-white/70 text-right"}`}>
                {formatMessageTime(message.created_at)}
              </span>
              {/* Статус доставки (пункт 6.1): черновик/сбой видны только для
                  исходящих в чатах, привязанных к Авито. */}
              {message.role !== "buyer" && current?.avito_chat_id && message.status === "draft" && (
                <span className="block text-[10px] text-[#1C1C1E]/80 mt-1 opacity-90">
                  черновик — покупателю не отправлено
                  {message.send_error ? `: ${message.send_error}` : ""}
                </span>
              )}
              {message.role !== "buyer" && current?.avito_chat_id && message.status === "failed" && (
                <span className="block text-[10px] text-white/80 mt-1">
                  не отправлено — ошибка Авито
                  {message.send_error ? `: ${message.send_error}` : ""}
                </span>
              )}
            </div>
          </div>
        ))}
        {escalated && (
          <div className="bg-[#3A1C1C] rounded-2xl p-4 flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-[#FF6B5E] shrink-0" />
            <div>
              <p className="text-sm text-white font-medium">ИИ не уверен в ответе. Требуется ваше участие</p>
              <p className="text-xs text-[#8E8E93] mt-1">Ответьте вручную в режиме «Я отвечаю» — затем сохраните ответ в обучение.</p>
            </div>
          </div>
        )}
        {teachPair && (
          <div className="bg-[#1C1C1E] rounded-2xl p-4 border border-[#A855F7]">
            <p className="text-sm text-white flex items-center gap-2"><Sparkles className="w-4 h-4 text-[#A855F7]" />Обучить ИИ этому ответу?</p>
            <p className="text-xs text-[#8E8E93] mt-2">Вопрос: «{teachPair.question}»</p>
            <p className="text-xs text-[#8E8E93]">Ответ: «{teachPair.answer}»</p>
            <div className="flex gap-2 mt-3">
              <Button variant="primary" onClick={() => void saveLearned()} disabled={teachSaving}>
                {teachSaving ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : null}Да, сохранить
              </Button>
              <Button variant="secondary" onClick={() => setTeachPair(null)} disabled={teachSaving}>Пропустить</Button>
            </div>
          </div>
        )}
        {teachDone && (
          <p className="rounded-xl bg-[#0F2B1D] border border-[#1E4D35] text-[#00D26A] p-3 text-sm">{teachDone}</p>
        )}
        {!messages.length && !teachPair && <p className="text-center text-sm text-[#8E8E93] pt-6">Сообщений пока нет</p>}
        <div ref={bottomRef} />
      </div>

      {!current.deleted_at && (
      <div className="shrink-0 px-3 pb-2">
        {templates.length > 0 && (
          <div className="px-1 pt-2 pb-1 flex gap-2 overflow-x-auto">
            {templates.map((template) => (
              <button key={template.id} onClick={() => { setInput(template.body); setEditingDraftId(null); }}
                className="whitespace-nowrap text-xs px-3 py-1.5 rounded-full bg-[#2C2C2E] text-white hover:bg-[#3A3A3C]">
                {template.title}
              </button>
            ))}
          </div>
        )}

        {/* Режим ввода: ручной ответ продавца или тестовое сообщение покупателя.
            Справа — тумблер автопилота (пункт 6.3): «выкл» = ответы ИИ остаются
            черновиками и не уходят покупателям в Авито. */}
        <div className="flex items-center gap-2 pt-2">
          <button type="button" onClick={() => setMode("seller")}
            className={`px-3.5 py-1.5 rounded-full text-xs transition-colors ${mode === "seller" ? "bg-[#A855F7] text-white font-medium" : "bg-[#2C2C2E] text-[#8E8E93] hover:text-white"}`}>
            Я отвечаю
          </button>
          <button type="button" onClick={() => setMode("buyer")} disabled={!!current?.avito_chat_id}
            title={current?.avito_chat_id ? "Тест недоступен для чата Авито. Создайте локальный чат без привязки." : "Тестовое сообщение от покупателя"}
            className={`px-3.5 py-1.5 rounded-full text-xs transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${mode === "buyer" ? "bg-[#A855F7] text-white font-medium" : "bg-[#2C2C2E] text-[#8E8E93] hover:text-white"}`}>
            Покупатель (тест)
          </button>
          <button type="button" onClick={() => void toggleAutopilot()}
            title="Автопилот: ответы ИИ уходят покупателям в Авито автоматически. Выключите — ответы будут сохраняться черновиками для вашей проверки. Хранится в настройках, действует для всех чатов."
            aria-label="Остановить/включить автопилот ИИ"
            className={`ml-auto px-3.5 py-1.5 rounded-full text-xs transition-colors flex items-center gap-1.5 ${autopilot === true ? "bg-[#0F2B1D] text-[#00D26A] border border-[#1E4D35]" : autopilot === false ? "bg-[#3A1C1C] text-[#FF6B5E] border border-[#5A2E2E]" : "bg-[#2C2C2E] text-[#8E8E93]"}`}>
            <span className={`w-2 h-2 rounded-full ${autopilot === true ? "bg-[#00D26A]" : autopilot === false ? "bg-[#FF6B5E]" : "bg-[#8E8E93]"}`} />
            Автопилот {autopilot === null ? "…" : autopilot ? "вкл" : "выкл"}
          </button>
        </div>
        <div className="pt-2 flex items-end gap-2">
          <textarea ref={inputRef} value={input} rows={1}
            onChange={(e) => setInput(e.target.value)}
            onFocus={() => setInputFocused(true)}
            onBlur={() => setInputFocused(false)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
            placeholder={mode === "seller" ? "Ваш ответ покупателю…" : "Сообщение от покупателя (тест)…"}
            className="field flex-1 rounded-2xl bg-[#242426] border-none resize-none max-h-32 min-h-[44px] leading-5" />
          <button onClick={() => void send()} disabled={sending || !input.trim()} title="Отправить" aria-label="Отправить"
            className="w-11 h-11 shrink-0 rounded-full bg-[#A855F7] text-white flex items-center justify-center disabled:opacity-40">
            {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </button>
        </div>
      </div>
      )}
      {error && <p className="px-3 pb-2 text-xs text-[#FF6B5E]">{error}</p>}
    </div>
  );

  return (
    <>
      {listView}
      {detailView}
    </>
  );
}
export default ChatView;
