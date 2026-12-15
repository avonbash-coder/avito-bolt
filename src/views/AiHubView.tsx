import { useCallback, useEffect, useRef, useState } from "react";
import {
  BarChart3, BookOpen, Bot, Copy, Loader2, Send, Settings2, Sparkles,
  ThumbsDown, ThumbsUp, TrendingUp, Wand2,
} from "lucide-react";
import { HUB_CHAT_NAME, supabase, type Message } from "@/lib/db";
import { ApiError, avitoApi, sendHubMessage } from "@/lib/api";
import AiToolsView from "@/views/AiToolsView";
import DemandView from "@/views/DemandView";
import KnowledgeView from "@/views/KnowledgeView";
import { Button, Card } from "@/components/ui";

type Section = "chat" | "knowledge" | "tools" | "analytics" | "style";
type ListingRow = Record<string, unknown>;

const SECTIONS: { id: Section; label: string; icon: typeof Bot }[] = [
  { id: "chat", label: "Чат с ИИ", icon: Bot },
  { id: "knowledge", label: "Знания", icon: BookOpen },
  { id: "tools", label: "Инструменты", icon: Wand2 },
  { id: "analytics", label: "Аналитика", icon: BarChart3 },
  { id: "style", label: "Стиль", icon: Settings2 },
];

const QUICK_PROMPTS = [
  "Улучши описание",
  "Как быстрее продать?",
  "Сделай аудит аккаунта",
  "Подбери стратегию продвижения",
  "Покажи воронку по объявлениям",
];

function AiHubView({ onOpenMenu }: { onOpenMenu: (id: string) => void }) {
  const [section, setSection] = useState<Section>("chat");
  const [chatId, setChatId] = useState<string | null>(null);
  const [chatError, setChatError] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [ratings, setRatings] = useState<Record<string, "up" | "down">>({});
  const [metricsLoading, setMetricsLoading] = useState(false);
  const [metricsNotice, setMetricsNotice] = useState("");
  const [metricsError, setMetricsError] = useState("");
  const bottomRef = useRef<HTMLDivElement>(null);

  // Системный чат вкладки «ИИ»: одна строка в chats с именем «Z.ai ассистент»
  // (ChatView не показывает её в списке диалогов с покупателями).
  useEffect(() => {
    let alive = true;
    (async () => {
      const { data } = await supabase.from("chats").select("id").eq("buyer_name", HUB_CHAT_NAME).limit(1).maybeSingle();
      let id = data?.id ?? null;
      if (!id) {
        const { data: created, error } = await supabase
          .from("chats")
          .insert({ buyer_name: HUB_CHAT_NAME, status: "closed", product_id: null })
          .select("id").maybeSingle();
        if (error) {
          if (alive) setChatError("Не удалось создать чат с ИИ: " + error.message);
          return;
        }
        id = created?.id ?? null;
      }
      if (alive) setChatId(id);
    })();
    return () => { alive = false; };
  }, []);

  // Сообщения чата + живая подписка: ответ ИИ появляется сам, без перезагрузки.
  const reloadMessages = useCallback(async (id: string) => {
    const { data } = await supabase.from("messages").select("*").eq("chat_id", id).order("created_at", { ascending: true }).limit(200);
    setMessages(data ?? []);
  }, []);

  useEffect(() => {
    if (!chatId) return;
    void reloadMessages(chatId);
    const channel = supabase
      .channel(`aihub-${chatId}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages", filter: `chat_id=eq.${chatId}` }, (payload) => {
        const item = payload.new as Message;
        setMessages((prev) => (prev.some((m) => m.id === item.id) ? prev : [...prev, item]));
      })
      .subscribe();
    return () => { void supabase.removeChannel(channel); };
  }, [chatId, reloadMessages]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages, section]);

  async function send(text: string) {
    const message = text.trim();
    if (!chatId || !message || sending) return;
    setInput("");
    setSending(true);
    setChatError("");
    try {
      await sendHubMessage(chatId, message);
      await reloadMessages(chatId); // подстраховка, если Realtime ещё не доставил
    } catch (e) {
      setChatError(e instanceof Error ? e.message : "ИИ не смог ответить. Проверьте ИИ-ключи в Настройках.");
    } finally {
      setSending(false);
    }
  }

  /** «Передать метрики в ИИ-чат»: реальные показатели объявлений из Авито API → вопрос в чат Z.ai. */
  async function sendListingsToChat() {
    setMetricsLoading(true);
    setMetricsError("");
    setMetricsNotice("");
    try {
      let result: { data?: unknown };
      try {
        result = await avitoApi<unknown>("itemsWithStats", {});
      } catch (first) {
        // старая версия avito-api без itemsWithStats — откат на items
        if (first instanceof ApiError && /Неизвестное действие/i.test(first.message)) {
          result = await avitoApi<unknown>("items", {});
        } else throw first;
      }
      const raw = result.data as { items?: ListingRow[]; resources?: ListingRow[] } | ListingRow[] | null;
      const list: ListingRow[] = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : Array.isArray(raw?.resources) ? raw.resources : [];
      if (!list.length) {
        setMetricsError("Авито не вернуло объявления. Откройте «Мои объявления» и обновите данные.");
        return;
      }
      const rows = list.slice(0, 30).map((item) => ({
        title: String(item.title ?? item.name ?? "Без названия"),
        price: Number(item.price ?? 0),
        views: Number(item.views ?? 0),
        contacts: Number(item.contacts ?? 0),
        favorites: Number(item.favorites ?? 0),
        status: String(item.status ?? ""),
      }));
      const views = rows.reduce((sum, row) => sum + row.views, 0);
      const contacts = rows.reduce((sum, row) => sum + row.contacts, 0);
      const question = [
        `Проанализируй воронку моих объявлений на Авито. Всего объявлений: ${list.length}${list.length > rows.length ? ` (в списке первые ${rows.length})` : ""}. Суммарно за 30 дней: ${views} просмотров, ${contacts} контактов.`,
        "Найди узкие места: где теряется эффективность (мало просмотров — заголовок/продвижение; просмотры есть, контактов нет — описание, цена, фото). Дай конкретные рекомендации по слабым объявлениям из списка.",
        "Данные объявлений (title, price ₽, views, contacts, favorites, status):",
        JSON.stringify(rows),
      ].join("\n");
      setMetricsNotice(`Отправляю ${rows.length} объявлений: ${views} просм., ${contacts} конт. за 30 дней.`);
      setSection("chat");
      await send(question);
    } catch (e) {
      setMetricsError(e instanceof Error ? e.message : "Не удалось получить метрики из Авито");
    } finally {
      setMetricsLoading(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* Шапка ИИ-центра */}
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-[#1C1C1E] border border-[#2C2C2E] flex items-center justify-center shrink-0">
          <Sparkles className="w-5 h-5 text-[#A855F7]" />
        </div>
        <div>
          <h1 className="text-2xl font-semibold text-white">ИИ-центр</h1>
          <p className="text-xs text-[#8E8E93]">ИИ: чат, знания, инструменты, аналитика</p>
        </div>
      </div>

      {/* Сегментированные чипсы-разделы */}
      <div className="flex gap-2 overflow-x-auto pb-1">
        {SECTIONS.map(({ id, label, icon: Icon }) => (
          <button key={id} onClick={() => setSection(id)}
            className={`flex items-center gap-1.5 whitespace-nowrap px-3.5 py-2 rounded-full text-sm transition-colors ${section === id ? "bg-[#A855F7] text-white font-medium" : "bg-[#1C1C1E] text-[#8E8E93] border border-[#2C2C2E] hover:text-white"}`}>
            <Icon className="w-4 h-4" /> {label}
          </button>
        ))}
      </div>

      {section === "chat" && (
        <div className="flex flex-col h-[62vh] min-h-[420px]">
          <div className="flex-1 overflow-y-auto px-1 py-2 space-y-2">
            {messages.length === 0 && !sending && (
              <div className="bg-[#1C1C1E] rounded-2xl p-6 text-center">
                <Bot className="w-10 h-10 mx-auto text-[#A855F7]" />
                <p className="text-sm text-white mt-3 font-medium">ИИ — ваш ассистент по Авито</p>
                <p className="text-xs text-[#8E8E93] mt-2">
                  Улучшение описаний, стратегия продаж, аудит аккаунта, разбор воронки.
                  История сохраняется в базе — можно вернуться и продолжить.
                </p>
                <p className="text-[11px] text-[#48484A] mt-3">ИИ может ошибаться. Проверяйте важную информацию.</p>
              </div>
            )}
            {messages.map((message) => {
              const isUser = message.role === "buyer"; // вопрос продавца
              return (
                <div key={message.id} className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}>
                  <div className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm whitespace-pre-wrap break-words ${isUser ? "bg-[#A855F7] text-white rounded-br-sm" : "bg-[#1C1C1E] border border-[#2C2C2E] text-white rounded-bl-sm"}`}>
                    {message.text}
                  </div>
                  {!isUser && (
                    <div className="flex items-center gap-1 mt-1">
                      <button onClick={() => void navigator.clipboard.writeText(message.text)} title="Скопировать ответ" aria-label="Скопировать ответ"
                        className="p-1.5 text-[#8E8E93] hover:text-white">
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                      <button onClick={() => setRatings((prev) => ({ ...prev, [message.id]: "up" }))} title="Полезный ответ" aria-label="Полезный ответ"
                        className={`p-1.5 ${ratings[message.id] === "up" ? "text-[#00D26A]" : "text-[#8E8E93] hover:text-white"}`}>
                        <ThumbsUp className="w-3.5 h-3.5" />
                      </button>
                      <button onClick={() => setRatings((prev) => ({ ...prev, [message.id]: "down" }))} title="Ответ не помог" aria-label="Ответ не помог"
                        className={`p-1.5 ${ratings[message.id] === "down" ? "text-[#FF6B5E]" : "text-[#8E8E93] hover:text-white"}`}>
                        <ThumbsDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
            {sending && <div className="flex items-center gap-2 text-[#8E8E93] text-sm px-1"><Loader2 className="w-4 h-4 animate-spin" /> ИИ думает…</div>}
            <div ref={bottomRef} />
          </div>

          {/* Быстрые подсказки-чипсы */}
          <div className="flex gap-2 overflow-x-auto py-2">
            {QUICK_PROMPTS.map((prompt) => (
              <button key={prompt} onClick={() => void send(prompt)} disabled={sending || !chatId}
                className="whitespace-nowrap text-xs px-3 py-1.5 rounded-full bg-[#2C2C2E] text-white hover:bg-[#3A3A3C] disabled:opacity-40">
                {prompt}
              </button>
            ))}
          </div>

          {/* Поле ввода с градиентной обводкой */}
          <div className="pt-1 flex items-center gap-2">
            <div className="flex-1 min-w-0 rounded-full p-[1.5px] bg-gradient-to-r from-[#A855F7] via-[#7C3AED] to-[#A855F7]">
              <input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void send(input); }}
                placeholder="Спросите о чём-нибудь…" disabled={!chatId || sending}
                className="w-full rounded-full bg-[#121212] px-4 py-2.5 text-sm text-white outline-none placeholder:text-[#8E8E93] disabled:opacity-50" />
            </div>
            <button onClick={() => void send(input)} disabled={sending || !input.trim() || !chatId} title="Отправить" aria-label="Отправить"
              className="w-11 h-11 shrink-0 rounded-full bg-[#A855F7] text-white flex items-center justify-center disabled:opacity-40">
              {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            </button>
          </div>
          {chatError && <p className="text-xs text-[#FF6B5E] pt-1.5">{chatError}</p>}
        </div>
      )}

      {section === "knowledge" && <KnowledgeView />}

      {section === "tools" && (
        <div className="space-y-4">
          <Card className="flex gap-3">
            <Wand2 className="w-5 h-5 text-[#A855F7] shrink-0" />
            <div>
              <p className="font-medium text-white">Контент для кабинета Авито</p>
              <p className="text-sm text-[#8E8E93] mt-1">
                Уникализация текстов и фото, подбор заголовков — ниже. Описание из товара базы собирает
                generate-listing в разделе «Товары и варианты» (меню). Готовое копируйте кнопкой «Скопировать»
                и вставляйте в кабинет Авито — создание объявлений через API закрыто.
              </p>
            </div>
          </Card>
          <AiToolsView initialTask="uniquify" />
        </div>
      )}

      {section === "analytics" && (
        <div className="space-y-4">
          <Card className="space-y-3">
            <div className="flex items-center gap-2 text-[#A855F7]">
              <TrendingUp className="w-5 h-5" />
              <h3 className="font-medium text-white">Воронка объявлений</h3>
            </div>
            <p className="text-sm text-[#8E8E93]">
              Передайте реальные показатели объявлений из Авито API (просмотры, контакты, избранное) в чат с ИИ —
              ассистент разберёт узкие места воронки и даст рекомендации.
            </p>
            <Button variant="primary" onClick={() => void sendListingsToChat()} disabled={metricsLoading || !chatId}>
              {metricsLoading ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Sparkles className="w-4 h-4 inline mr-2" />}
              Передать метрики в ИИ-чат
            </Button>
            {metricsNotice && <p className="text-xs text-[#00D26A]">{metricsNotice}</p>}
            {metricsError && <p className="text-xs text-[#FF6B5E]">{metricsError}</p>}
          </Card>
          <DemandView />
        </div>
      )}

      {section === "style" && (
        <div className="space-y-4">
          <Card className="flex gap-3">
            <Settings2 className="w-5 h-5 text-[#A855F7] shrink-0" />
            <div>
              <p className="font-medium text-white">Как ИИ отвечает покупателям</p>
              <p className="text-sm text-[#8E8E93] mt-1">
                Edge-функция ai-chat собирает каждый ответ из: базы знаний (вкладка «Знания» здесь),
                системного промпта и стиля общения из «Настроек» (system_prompt / reply_style),
                шаблонов быстрых ответов reply_templates. Меняйте манеру ответов в настройках —
                новый ответ сразу пойдёт в этом стиле.
              </p>
            </div>
          </Card>
          <Card className="flex gap-3">
            <Sparkles className="w-5 h-5 text-[#A855F7] shrink-0" />
            <div>
              <p className="font-medium text-white">Обучение на ваших ответах</p>
              <p className="text-sm text-[#8E8E93] mt-1">
                После ручного ответа покупателю в «Чатах» появляется карточка «✨ Обучить ИИ этому ответу?» —
                сохранённые пары попадают в «Выученные ответы из чатов» и используются автоматически.
              </p>
            </div>
          </Card>
          <Button variant="primary" onClick={() => onOpenMenu("settings")}>
            <Settings2 className="w-4 h-4 inline mr-2" /> Открыть настройки стиля и ИИ-ключей
          </Button>
        </div>
      )}
    </div>
  );
}

export default AiHubView;
