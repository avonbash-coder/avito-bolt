import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronLeft, Loader2, MoreVertical, Plus, RefreshCw, Search, Send, Sparkles, StickyNote, Trash2 } from "lucide-react";
import { supabase, HUB_CHAT_NAME, type Chat, type Message, type Product, type ReplyTemplate } from "@/lib/db";
import { loadChats, loadMessages, sendChatMessage, syncAvito } from "@/lib/api";
import { Button } from "@/components/ui";

const ESCALATION_WORDS = ["брак", "жалоба", "возврат", "скидк", "дешевле", "торг"];

// Системные чаты Авито не показываем: это внутренние чаты приложения,
// а не диалоги с покупателями. Сюда же — чат вкладки «ИИ» (Z.ai ассистент):
// это разговор продавца с ассистентом, а не диалог с покупателем.
const SYSTEM_CHAT_NAMES = ["авито", "поддержка авито", HUB_CHAT_NAME.toLowerCase()];

type LastInfo = { text: string; role: string; at: string };

function playNotificationSound() {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.2, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
    osc.start();
    osc.stop(ctx.currentTime + 0.5);
  } catch {
    // звук не критичен
  }
}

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

function ChatView() {
  const [chats, setChats] = useState<Chat[]>([]);
  const [lastByChat, setLastByChat] = useState<Record<string, LastInfo>>({});
  const [products, setProducts] = useState<Product[]>([]);
  const [templates, setTemplates] = useState<ReplyTemplate[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [teachPair, setTeachPair] = useState<{ question: string; answer: string } | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "unread">("all");
  const [menuOpen, setMenuOpen] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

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
      if (!map[row.chat_id]) map[row.chat_id] = { text: row.text, role: row.role, at: row.created_at };
    }
    setLastByChat(map);
  }, []);

  useEffect(() => {
    void refresh();
    supabase.from("products").select("*").order("name").then(({ data }) => setProducts(data ?? []));
    supabase.from("reply_templates").select("*").order("created_at").then(({ data }) => setTemplates(data ?? []));
  }, [refresh]);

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
      }
    }).subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [activeId]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages]);

  function openChat(id: string) {
    setActiveId(id);
    setMessages([]);
    setInput("");
    setTeachPair(null);
    setError("");
    setMenuOpen(false);
  }

  function backToList() {
    setActiveId(null);
    setMessages([]);
    void refresh();
  }

  async function newChat() {
    const { data } = await supabase.from("chats").insert({ buyer_name: "Новый покупатель", product_id: products[0]?.id ?? null }).select().maybeSingle();
    if (data) {
      await refresh();
      openChat(data.id);
    }
  }

  // Ручной ответ продавца (кнопка или Enter): после отправки показываем карточку
  // «✨ Обучить Z.ai этому ответу?» с вопросом покупателя и этим ответом.
  async function send() {
    if (!activeId || !input.trim() || sending) return;
    const text = input.trim();
    setInput("");
    setTeachPair({ question: messages.filter((m) => m.role === "buyer").slice(-1)[0]?.text ?? "Вопрос покупателя", answer: text });
    setSending(true);
    setError("");
    try {
      await sendChatMessage(activeId, text);
      setMessages(await loadMessages(activeId));
      await refresh();
    } catch (e) {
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
    if (!window.confirm("Удалить диалог?")) return;
    await supabase.from("chats").delete().eq("id", current.id);
    setActiveId(null);
    void refresh();
  }

  async function saveKnowledge() {
    if (!teachPair || !activeId) return;
    // source: "chat" — пара попадёт в блок «Выученные ответы из чатов»
    // Базы знаний. Если миграция с колонкой source ещё не применена,
    // повторяем вставку без source (как раньше).
    const { error } = await supabase.from("knowledge_items").insert({ product_id: null, question: teachPair.question, answer: teachPair.answer, source: "chat" });
    if (error) await supabase.from("knowledge_items").insert({ product_id: null, question: teachPair.question, answer: teachPair.answer });
    setTeachPair(null);
  }

  const current = chats.find((chat) => chat.id === activeId) ?? null;

  // Диалоги: только покупатели (без системных чатов Авито), фильтр и поиск.
  const visibleChats = useMemo(() => {
    const q = query.trim().toLowerCase();
    return chats.filter((chat) => {
      if (SYSTEM_CHAT_NAMES.includes(chat.buyer_name.trim().toLowerCase())) return false;
      if (filter === "unread" && !chat.needs_attention) return false;
      if (!q) return true;
      const product = chat.product_id ? products.find((p) => p.id === chat.product_id) : undefined;
      const hay = [chat.buyer_name, product?.name ?? "", lastByChat[chat.id]?.text ?? ""].join(" ").toLowerCase();
      return hay.includes(q);
    });
  }, [chats, filter, query, products, lastByChat]);

  const escalated = messages.some((message) => message.role === "buyer" && ESCALATION_WORDS.some((word) => message.text.toLowerCase().includes(word)));

  // ============ Список диалогов ============
  if (!current) {
    return (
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
            const time = formatTime(last?.at ?? chat.updated_at);
            const isOut = last?.role === "assistant" || last?.role === "seller";
            const letter = chat.buyer_name.trim().charAt(0).toUpperCase() || "?";
            return (
              <button key={chat.id} onClick={() => openChat(chat.id)}
                className="w-full min-w-0 flex items-center gap-3 px-2 py-3 rounded-2xl hover:bg-[#1C1C1E] transition-colors text-left">
                <div className="w-14 h-14 rounded-[14px] bg-[#2C2C2E] flex items-center justify-center shrink-0 text-lg font-semibold text-[#8E8E93]">
                  {letter}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className={`text-base text-white truncate ${chat.needs_attention ? "font-bold" : "font-semibold"}`}>{chat.buyer_name}</span>
                    <span className="text-xs text-[#8E8E93] shrink-0 flex items-center gap-1.5">
                      {time}
                      {chat.needs_attention && <span className="w-2 h-2 rounded-full bg-[#A855F7]" />}
                    </span>
                  </div>
                  {product && (
                    <p className="text-[13px] text-[#8E8E93] truncate mt-0.5">{product.name} · {Number(product.base_price).toLocaleString("ru-RU")} ₽</p>
                  )}
                  <div className="flex items-center justify-between gap-2 mt-0.5">
                    <p className={`text-sm truncate ${chat.needs_attention ? "text-white" : "text-[#8E8E93]"}`}>{last?.text ?? "Нет сообщений"}</p>
                    {isOut && <Check className="w-4 h-4 text-[#0A84FF] shrink-0" />}
                  </div>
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
      </div>
    );
  }

  // ============ Открытый диалог: на всю ширину ============
  return (
    <div className="flex flex-col h-[70vh] min-h-[460px]">
      <div className="flex items-center gap-2 pb-2 border-b border-[#2C2C2E]">
        <button onClick={backToList} aria-label="Назад" title="Назад"
          className="w-9 h-9 rounded-full flex items-center justify-center text-white hover:bg-[#2C2C2E] shrink-0">
          <ChevronLeft className="w-5 h-5" />
        </button>
        <div className="w-9 h-9 rounded-full bg-[#2C2C2E] flex items-center justify-center text-sm font-semibold text-[#8E8E93] shrink-0">
          {current.buyer_name.trim().charAt(0).toUpperCase() || "?"}
        </div>
        <input defaultValue={current.buyer_name} onBlur={(e) => void renameChat(current, e.target.value)}
          className="flex-1 min-w-0 font-semibold text-white bg-transparent outline-none border-b border-transparent focus:border-[#A855F7]" />
        <select value={current.status} onChange={(e) => void changeStatus(current, e.target.value)} className="field w-auto text-xs" title="Статус диалога">
          <option value="active">Активный</option>
          <option value="lead">Лид</option>
          <option value="closed">Закрыт</option>
        </select>
        <button onClick={() => void deleteChat(current)} className="text-[#8E8E93] hover:text-[#FF3B30] shrink-0" title="Удалить диалог" aria-label="Удалить диалог">
          <Trash2 className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-1 py-3 space-y-2">
        {messages.map((message) => (
          <div key={message.id} className={`flex ${message.role === "buyer" ? "justify-start" : "justify-end"}`}>
            <div className={`max-w-[75%] rounded-2xl px-3.5 py-2.5 text-sm whitespace-pre-wrap break-words ${message.role === "buyer" ? "bg-[#1C1C1E] text-white rounded-bl-sm" : "bg-[#A855F7] text-white rounded-br-sm"}`}>
              {message.text}
            </div>
          </div>
        ))}
        {escalated && (
          <div className="bg-[#3A1C1C] rounded-2xl p-4 flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-[#FF6B5E] shrink-0" />
            <div>
              <p className="text-sm text-white font-medium">Z.ai не уверен в ответе. Вопрос требует вашего участия.</p>
              <p className="text-xs text-[#8E8E93] mt-1">Ответьте вручную — затем сохраните ответ в обучение.</p>
            </div>
          </div>
        )}
        {teachPair && (
          <div className="bg-[#1C1C1E] rounded-2xl p-4 border border-[#A855F7]">
            <p className="text-sm text-white flex items-center gap-2"><Sparkles className="w-4 h-4 text-[#A855F7]" />Обучить Z.ai этому ответу?</p>
            <p className="text-xs text-[#8E8E93] mt-2">Вопрос: «{teachPair.question}»</p>
            <p className="text-xs text-[#8E8E93]">Ответ: «{teachPair.answer}»</p>
            <div className="flex gap-2 mt-3">
              <Button variant="primary" onClick={() => void saveKnowledge()}>Да, сохранить</Button>
              <Button variant="secondary" onClick={() => setTeachPair(null)}>Пропустить</Button>
            </div>
          </div>
        )}
        {!messages.length && !teachPair && <p className="text-center text-sm text-[#8E8E93] pt-6">Сообщений пока нет</p>}
        <div ref={bottomRef} />
      </div>

      {templates.length > 0 && (
        <div className="px-1 pt-2 pb-1 flex gap-2 overflow-x-auto">
          {templates.map((template) => (
            <button key={template.id} onClick={() => setInput(template.body)}
              className="whitespace-nowrap text-xs px-3 py-1.5 rounded-full bg-[#2C2C2E] text-white hover:bg-[#3A3A3C]">
              {template.title}
            </button>
          ))}
        </div>
      )}

      <div className="pt-2 flex items-center gap-2">
        <input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void send(); }}
          placeholder="Сообщение" className="field rounded-full bg-[#242426] border-none" />
        <button onClick={() => void send()} disabled={sending || !input.trim()} title="Отправить" aria-label="Отправить"
          className="w-11 h-11 shrink-0 rounded-full bg-[#A855F7] text-white flex items-center justify-center disabled:opacity-40">
          {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
        </button>
      </div>
      {error && <p className="text-xs text-[#FF6B5E] pt-1.5">{error}</p>}
    </div>
  );
}
export default ChatView;
