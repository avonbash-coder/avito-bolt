import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, MessageSquareText } from "lucide-react";
import { supabase, type Message } from "@/lib/db";

type ChatLite = { id: string; buyer_name: string | null; item_title: string | null; avito_chat_id: string | null };
type MessageRow = Message & { chat?: ChatLite | ChatLite[] | null };
type Period = "7" | "30" | "all";
type RoleFilter = "all" | "buyer" | "seller";

const PAGE_SIZE = 50;

function chatOf(row: MessageRow): ChatLite | null {
  const chat = row.chat;
  return Array.isArray(chat) ? chat[0] ?? null : chat ?? null;
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString("ru-RU", {
    day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
  });
}

function MessagesView() {
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [period, setPeriod] = useState<Period>("30");
  const [role, setRole] = useState<RoleFilter>("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState("");

  const fetchPage = useCallback(async (offset: number): Promise<MessageRow[]> => {
    const cutoff = period === "all"
      ? null
      : new Date(Date.now() - Number(period) * 86_400_000).toISOString();

    let primary = supabase
      .from("messages")
      .select("*, chat:chats!inner(buyer_name, item_title, avito_chat_id)")
      .not("chat.avito_chat_id", "is", null)
      .order("created_at", { ascending: false })
      .range(offset, offset + PAGE_SIZE - 1);
    if (cutoff) primary = primary.gte("created_at", cutoff);

    const first = await primary;
    if (!first.error) return (first.data ?? []) as MessageRow[];

    // Запасной путь, если PostgREST не принимает фильтр по вложенной таблице.
    const { data: chats, error: chatsError } = await supabase
      .from("chats")
      .select("id, buyer_name, item_title, avito_chat_id")
      .not("avito_chat_id", "is", null)
      .limit(1000);
    if (chatsError) throw chatsError;

    const chatRows = (chats ?? []) as ChatLite[];
    const chatMap = new Map(chatRows.map((chat) => [chat.id, chat]));
    const ids = chatRows.map((chat) => chat.id);
    if (!ids.length) return [];

    let fallback = supabase
      .from("messages")
      .select("*")
      .in("chat_id", ids)
      .order("created_at", { ascending: false })
      .range(offset, offset + PAGE_SIZE - 1);
    if (cutoff) fallback = fallback.gte("created_at", cutoff);

    const second = await fallback;
    if (second.error) throw second.error;
    return ((second.data ?? []) as Message[]).map((row) => ({ ...row, chat: chatMap.get(row.chat_id) ?? null }));
  }, [period]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const rows = await fetchPage(0);
      setMessages(rows);
      setPage(0);
      setHasMore(rows.length === PAGE_SIZE);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось загрузить сообщения");
      setMessages([]);
      setHasMore(false);
    } finally {
      setLoading(false);
    }
  }, [fetchPage]);

  useEffect(() => { void load(); }, [load]);

  async function loadMore() {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    setError("");
    try {
      const nextPage = page + 1;
      const rows = await fetchPage(nextPage * PAGE_SIZE);
      setMessages((prev) => {
        const seen = new Set(prev.map((row) => row.id));
        return [...prev, ...rows.filter((row) => !seen.has(row.id))];
      });
      setPage(nextPage);
      setHasMore(rows.length === PAGE_SIZE);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось загрузить ещё сообщения");
    } finally {
      setLoadingMore(false);
    }
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return messages.filter((message) => {
      const isBuyer = message.role === "buyer";
      if (role === "buyer" && !isBuyer) return false;
      if (role === "seller" && isBuyer) return false;
      if (!q) return true;
      const chat = chatOf(message);
      return message.text.toLowerCase().includes(q)
        || (chat?.buyer_name ?? "").toLowerCase().includes(q)
        || (chat?.item_title ?? "").toLowerCase().includes(q);
    });
  }, [messages, role, query]);

  const periodOptions: Array<{ id: Period; label: string }> = [
    { id: "7", label: "7 дней" },
    { id: "30", label: "30 дней" },
    { id: "all", label: "Всё время" },
  ];
  const roleOptions: Array<{ id: RoleFilter; label: string }> = [
    { id: "all", label: "Все" },
    { id: "buyer", label: "Покупатели" },
    { id: "seller", label: "Мои ответы" },
  ];

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-2xl font-semibold">Все сообщения</h2>
        <p className="text-[#8E8E93] text-sm mt-1">
          Переписка из чатов Авито. Покупатель — слева, ваши ответы — справа. Текст показывается как есть, без пересказа ИИ.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        {periodOptions.map((option) => (
          <button key={option.id} onClick={() => setPeriod(option.id)}
            className={`px-3 py-1.5 rounded-full text-xs transition-colors ${period === option.id ? "bg-[#A855F7] text-white font-medium" : "bg-[#1C1C1E] text-[#8E8E93] hover:text-white"}`}>
            {option.label}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        {roleOptions.map((option) => (
          <button key={option.id} onClick={() => setRole(option.id)}
            className={`px-3 py-1.5 rounded-full text-xs transition-colors ${role === option.id ? "bg-[#2C2C2E] text-white font-medium" : "bg-[#1C1C1E] text-[#8E8E93] hover:text-white"}`}>
            {option.label}
          </button>
        ))}
      </div>

      <input value={query} onChange={(e) => setQuery(e.target.value)}
        placeholder="Поиск по тексту, покупателю или товару" className="field" />

      {error && (
        <div className="rounded-xl bg-[#3A1C1C] border border-[#5A2A2A] px-4 py-3 text-sm text-[#FFB4A8]">{error}</div>
      )}

      {loading && messages.length === 0 ? (
        <div className="flex justify-center py-20 text-[#8E8E93]"><Loader2 className="w-6 h-6 animate-spin" /></div>
      ) : filtered.length === 0 ? (
        <div className="bg-[#1C1C1E] rounded-xl border border-dashed border-[#3A3A3C] py-16 flex flex-col items-center text-[#8E8E93]">
          <MessageSquareText className="w-10 h-10 mb-3" />
          <p className="text-sm">Сообщений за этот период нет.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((message) => {
            const chat = chatOf(message);
            const isBuyer = message.role === "buyer";
            return (
              <div key={message.id} className={`flex ${isBuyer ? "justify-start" : "justify-end"}`}>
                <div className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 border ${isBuyer ? "bg-[#1C1C1E] border-[#2C2C2E] rounded-bl-sm" : "bg-[#2A1B3D] border-[#4C2A6B] rounded-br-sm"}`}>
                  <div className="flex items-center justify-between gap-3 text-[10px]">
                    <span className={isBuyer ? "text-[#00D26A]" : "text-[#C084FC]"}>{isBuyer ? "Покупатель" : "Вы"}</span>
                    <span className="text-[#8E8E93]">{formatDate(message.created_at)}</span>
                  </div>
                  <p className="text-sm text-white mt-1 whitespace-pre-wrap break-words">{message.text}</p>
                  <div className="flex items-center gap-2 flex-wrap mt-1 text-[10px] text-[#8E8E93]">
                    <span className="truncate">{chat?.buyer_name || "Покупатель"}</span>
                    {chat?.item_title && <span className="truncate">· {chat.item_title}</span>}
                    {message.status === "draft" && <span className="text-[#FFB4A8]">черновик</span>}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {hasMore && (
        <button onClick={() => void loadMore()} disabled={loadingMore}
          className="w-full py-3 rounded-full bg-[#2C2C2E] text-white text-sm font-medium disabled:opacity-60 flex items-center justify-center gap-2">
          {loadingMore && <Loader2 className="w-4 h-4 animate-spin" />}
          {loadingMore ? "Загружаю…" : "Показать ещё"}
        </button>
      )}
    </div>
  );
}

export default MessagesView;
