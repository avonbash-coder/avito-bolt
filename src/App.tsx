import { useCallback, useEffect, useRef, useState } from "react";
import { App as CapacitorApp } from "@capacitor/app";
import {
  BarChart3, Bell, BookOpen, ClipboardList, Eye, FileText, Heart, Home, Image, LayoutDashboard,
  MessageCircle, MessageSquareText, Package, PackageOpen, Plus, RotateCcw, Search, Settings,
  ShoppingBag, Sparkles, Type, User, UserCheck, Users2, WalletCards,
} from "lucide-react";
import ChatView from "@/views/ChatView";
import ListingsView from "@/views/ListingsView";
import AiHubView from "@/views/AiHubView";
import KnowledgeView from "@/views/KnowledgeView";
import LeadsView from "@/views/LeadsView";
import OrdersView from "@/views/OrdersView";
import DemandView from "@/views/DemandView";
import StatsView from "@/views/StatsView";
import WaitlistView from "@/views/WaitlistView";
import ReviewsView from "@/views/ReviewsView";
import ReturnsView from "@/views/ReturnsView";
import IncomeView from "@/views/IncomeView";
import StockView from "@/views/StockView";
import AiToolsView from "@/views/AiToolsView";
import SettingsView from "@/views/SettingsView";
import ProductsView from "@/views/ProductsView";
import { supabase } from "@/lib/db";
import { AVITO_SYNC_EVENT, syncAvito } from "@/lib/api";
import { runBackHandlers } from "@/lib/back";
import { OPEN_CHAT_EVENT } from "@/lib/nav";

type MenuItem = { id: string; label: string; icon: typeof LayoutDashboard };
type Tab = "home" | "chats" | "stock" | "ai" | "profile";
type NavState = { tab: Tab; menuItem: string | null };

const NAV_STATE_KEY = "avito-nav";

const menuGroups: { title: string; items: MenuItem[] }[] = [
  {
    title: "ТОРГОВЛЯ И КЛИЕНТЫ",
    items: [
      { id: "listings", label: "Мои объявления", icon: LayoutDashboard },
      { id: "manage", label: "Работа с объявлениями", icon: ClipboardList },
      { id: "chat", label: "Сообщения с ИИ", icon: MessageSquareText },
      { id: "orders", label: "Заказы и заявки", icon: PackageOpen },
      { id: "leads", label: "Лиды (заявки покупателей)", icon: UserCheck },
      { id: "waitlist", label: "Лист ожидания", icon: Users2 },
    ],
  },
  {
    title: "АНАЛИТИКА И ПРОДВИЖЕНИЕ",
    items: [
      { id: "demand", label: "Аналитика спроса", icon: Search },
      { id: "stats", label: "Статистика", icon: BarChart3 },
      { id: "analyze", label: "Анализ объявлений", icon: Sparkles },
    ],
  },
  {
    title: "ФИНАНСЫ И СКЛАД",
    items: [
      { id: "income", label: "Доход", icon: WalletCards },
      { id: "stock", label: "Склад", icon: PackageOpen },
      { id: "products", label: "Товары и варианты", icon: Package },
      { id: "returns", label: "Возвраты на склад", icon: RotateCcw },
    ],
  },
  {
    title: "ИИ И КОНТЕНТ",
    items: [
      { id: "knowledge", label: "База знаний", icon: BookOpen },
      { id: "photo", label: "Уникализация фото", icon: Image },
      { id: "text", label: "Уникализация текстов", icon: Type },
      { id: "headlines", label: "Подбор заголовков", icon: FileText },
    ],
  },
  {
    title: "РЕПУТАЦИЯ И НАСТРОЙКИ",
    items: [
      { id: "reviews", label: "Отзывы", icon: Heart },
      { id: "settings", label: "Настройки", icon: Settings },
    ],
  },
];

function tabView(id: string, onOpenProducts?: () => void): () => JSX.Element {
  switch (id) {
    case "listings": return ListingsView;
    case "manage": return ListingsView;
    case "products": return ProductsView;
    case "chat": return ChatView;
    case "orders": return OrdersView;
    case "leads": return () => <LeadsView onOpenProducts={onOpenProducts} />;
    case "waitlist": return WaitlistView;
    case "demand": return DemandView;
    case "stats": return StatsView;
    case "analyze": return () => <AiToolsView initialTask="analyzeListing" />;
    case "income": return IncomeView;
    case "stock": return StockView;
    case "returns": return ReturnsView;
    case "photo": return () => <AiToolsView initialTask="photoAdvice" />;
    case "text": return () => <AiToolsView initialTask="uniquify" />;
    case "headlines": return () => <AiToolsView initialTask="headlines" />;
    case "reviews": return ReviewsView;
    case "knowledge": return KnowledgeView;
    case "settings": return SettingsView;
    default: return SettingsView;
  }
}

function Logo({ className = "w-9 h-9" }: { className?: string }) {
  return (
    <svg viewBox="0 0 512 512" className={className} aria-hidden="true">
      <circle cx="180" cy="185" r="92" fill="#04E061" />
      <circle cx="342" cy="172" r="68" fill="#FF4053" />
      <circle cx="172" cy="342" r="72" fill="#965EEB" />
      <circle cx="338" cy="336" r="102" fill="#00AAFF" />
    </svg>
  );
}

const HOME_CACHE_KEY = "avito-home-items";
const HOME_CACHE_TTL_MS = 10 * 60_000;

type HomeCache = { items: Array<Record<string, unknown>>; updatedAt: string; savedAt: number };

function readHomeCache(): HomeCache | null {
  try {
    const raw = localStorage.getItem(HOME_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<HomeCache>;
    if (!Array.isArray(parsed.items)) return null;
    return {
      items: parsed.items,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      savedAt: Number(parsed.savedAt) || 0,
    };
  } catch {
    return null;
  }
}

function writeHomeCache(items: Array<Record<string, unknown>>, updatedAt: string) {
  try {
    localStorage.setItem(HOME_CACHE_KEY, JSON.stringify({ items, updatedAt, savedAt: Date.now() }));
  } catch {
    // Приватный режим или переполнение — кэш не критичен.
  }
}

function HomeScreen({ onOpenChats, onOpen }: { onOpenChats: () => void; onOpen: (id: string) => void }) {
  const [cache] = useState<HomeCache | null>(() => readHomeCache());
  const [items, setItems] = useState<Array<Record<string, unknown>>>(cache?.items ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [updatedAt, setUpdatedAt] = useState<string>(cache?.updatedAt ?? "");
  const [orders, setOrders] = useState(0);
  const [unread, setUnread] = useState(0);

  const refreshCounts = useCallback(async () => {
    try {
      const { supabase } = await import("@/lib/db");
      const [{ count: ordersCount }, { count: unreadCount }] = await Promise.all([
        supabase.from("orders").select("*", { count: "exact", head: true }).eq("status", "new"),
        supabase.from("chats").select("*", { count: "exact", head: true })
          .eq("needs_attention", true)
          .neq("status", "closed")
          .not("avito_chat_id", "is", null),
      ]);
      setOrders(ordersCount ?? 0);
      setUnread(unreadCount ?? 0);
    } catch (e) {
      const err = e as { message?: string; hint?: string };
      setError(`${err?.message || "Не удалось обновить счётчики"}${err?.hint ? ` ${err.hint}` : ""}`);
    }
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const { avitoApi } = await import("@/lib/api");
      // itemsWithStats: объявления + просмотры/контакты за 30 дней одним запросом.
      // Старая версия функции на сервере (без itemsWithStats) — откат на items.
      let result: { data?: unknown };
      try {
        result = await avitoApi<unknown>("itemsWithStats", {});
      } catch (first) {
        if (first instanceof Error && /Неизвестное действие/i.test(first.message)) {
          result = await avitoApi<unknown>("items", {});
        } else throw first;
      }
      // Ответ Авито приходит как массив ИЛИ объект { items } / { resources } —
      // раньше главная страница понимала только массив и всегда показывала пусто.
      const raw = result.data as
        | { items?: Array<Record<string, unknown>>; resources?: Array<Record<string, unknown>> }
        | Array<Record<string, unknown>>
        | null;
      const data: Array<Record<string, unknown>> = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.items)
          ? raw.items
          : Array.isArray(raw?.resources)
            ? raw.resources
            : [];
      const stamp = new Date().toLocaleString("ru-RU", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
      setItems(data);
      setUpdatedAt(stamp);
      writeHomeCache(data, stamp);
      await refreshCounts();
    } catch (e) {
      // Ошибку показываем честно: сразу видно, что чинить (раньше — молчаливые прочерки).
      const err = e as { message?: string; hint?: string };
      setError(`${err?.message || "Не удалось обновить данные"}${err?.hint ? ` ${err.hint}` : ""}`);
    } finally {
      setLoading(false);
    }
  }, [refreshCounts]);

  // Главная не должна показывать нули после возврата в приложение: сначала
  // берём объявления из кэша, затем обновляем счётчики; объявления — только
  // если кэша нет или он старше 10 минут.
  useEffect(() => {
    const stale = !cache || Date.now() - cache.savedAt > HOME_CACHE_TTL_MS;
    if (stale) void refresh();
    else void refreshCounts();
    const onSync = () => { void refreshCounts(); };
    window.addEventListener(AVITO_SYNC_EVENT, onSync);
    return () => window.removeEventListener(AVITO_SYNC_EVENT, onSync);
  }, [cache, refresh, refreshCounts]);

  const totalViews = items.reduce((sum, item) => sum + Number(item.views ?? 0), 0);
  const totalContacts = items.reduce((sum, item) => sum + Number(item.contacts ?? 0), 0);
  const activeCount = items.filter((item) => item.status === "active" || item.status === "Активно").length;

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Logo className="w-9 h-9" />
          <h1 className="text-2xl font-semibold text-white">Avi-Helper</h1>
        </div>
        <div className="relative">
          <Bell className="w-6 h-6 text-white" />
          {unread > 0 && <span className="absolute -top-1 -right-1 bg-[#FF3B30] text-white text-[10px] w-4 h-4 rounded-full flex items-center justify-center">{unread}</span>}
        </div>
      </div>
      <div className="home-search-sticky -mx-4 px-4 pb-3">
        <div className="relative">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[#8E8E93]" />
          <input placeholder="Поиск" className="field pl-9 rounded-xl bg-[#1C1C1E] border-none" />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">Заказы</p><p className="text-2xl font-semibold mt-1 text-white">{orders}</p></div>
        <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">Активные</p><p className="text-2xl font-semibold mt-1 text-white">{activeCount}</p></div>
        <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">Объявления</p><p className="text-2xl font-semibold mt-1 text-white">{items.length || 0}</p></div>
        <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">Непрочитанные</p><p className="text-2xl font-semibold mt-1 text-white">{unread}</p></div>
      </div>
      <button onClick={refresh} disabled={loading} className="w-full py-3 rounded-full bg-[#A855F7] text-white text-sm font-medium flex items-center justify-center gap-2 disabled:opacity-50">
        {loading ? <Sparkles className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />} Обновить данные
      </button>
      {error && <p className="text-sm text-[#FF6B5E] bg-[#3A1C1C] rounded-lg p-3">{error}</p>}
      <button onClick={onOpenChats} className="w-full py-3 rounded-full bg-[#2C2C2E] text-white text-sm font-medium flex items-center justify-center gap-2">
        <MessageCircle className="w-4 h-4" /> Открыть чаты
      </button>
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-white">Мои объявления</h2>
        <button onClick={refresh} className="text-xs px-3 py-1.5 rounded-full bg-[#2C2C2E] text-white">Обновить</button>
      </div>
      {updatedAt && <p className="text-xs text-[#8E8E93]">Обновлено: {updatedAt}</p>}
      {items.length > 0 && <p className="text-xs text-[#8E8E93]">Всего: {items.length} (Активных: {activeCount}) · За 30 дней: {totalViews} просм. · {totalContacts} конт.</p>}
      {items.length ? items.map((item, index) => (
        <div key={String(item.id ?? index)} className="bg-[#1C1C1E] rounded-2xl p-4 flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-[#2C2C2E] flex items-center justify-center text-[#8E8E93]"><ShoppingBag className="w-5 h-5" /></div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-white truncate">{String(item.title ?? item.name ?? "Без названия")}</p>
            <p className="text-xs text-[#8E8E93] mt-1 flex items-center gap-3"><span>{Number(item.price ?? 0)} ₽</span><span className="flex items-center gap-1"><Eye className="w-3.5 h-3.5" />{String(item.views ?? 0)}</span><span className="flex items-center gap-1"><MessageCircle className="w-3.5 h-3.5" />{String(item.contacts ?? 0)}</span></p>
          </div>
          <span className="text-[10px] bg-[#A855F7] text-white px-2 py-0.5 rounded-full uppercase">{String(item.status ?? "—")}</span>
        </div>
      )) : <p className="text-sm text-[#8E8E93]">Нажмите «Обновить данные», чтобы загрузить объявления из Авито.</p>}
      <button onClick={() => onOpen("listings")} className="text-xs text-[#A855F7]">Открыть все объявления →</button>
    </div>
  );
}

function ProfileScreen({ onOpen }: { onOpen: (id: string) => void }) {
  // Реальные счётчики из базы: заказы/отзывы/лист ожидания/возвраты.
  // Рейтинг и кошелёк Авито через API недоступны — фейковых цифр не показываем.
  const [counts, setCounts] = useState({ orders: 0, reviews: 0, waitlist: 0, returns: 0 });
  useEffect(() => {
    let alive = true;
    (async () => {
      const [o, r, w, ret] = await Promise.all([
        supabase.from("orders").select("id", { count: "exact", head: true }).eq("status", "new"),
        supabase.from("reviews").select("id", { count: "exact", head: true }),
        supabase.from("waitlist").select("id", { count: "exact", head: true }).eq("status", "waiting"),
        supabase.from("returns_tbl").select("id", { count: "exact", head: true }),
      ]);
      if (alive) setCounts({ orders: o.count ?? 0, reviews: r.count ?? 0, waitlist: w.count ?? 0, returns: ret.count ?? 0 });
    })();
    return () => { alive = false; };
  }, []);
  return (
    <div className="space-y-5 pb-4">
      <h1 className="text-2xl font-semibold text-white">Лера ›</h1>
      <div className="grid grid-cols-2 gap-3">
        <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">Новые заказы</p><p className="text-2xl font-semibold mt-1 text-white">{counts.orders}</p></div>
        <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">Отзывы в базе</p><p className="text-2xl font-semibold mt-1 text-white">{counts.reviews}</p></div>
        <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">Лист ожидания</p><p className="text-2xl font-semibold mt-1 text-white">{counts.waitlist}</p></div>
        <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">Возвраты</p><p className="text-2xl font-semibold mt-1 text-white">{counts.returns}</p></div>
      </div>
      <p className="text-xs text-[#8E8E93] px-1">Рейтинг и кошелёк Авито через API недоступны — проверяйте их в кабинете Авито. Выше — реальные счётчики из базы помощника.</p>
      {menuGroups.map((group) => (
        <div key={group.title}>
          <p className="text-[10px] uppercase tracking-[.16em] text-[#8E8E93] mb-2 px-1">{group.title}</p>
          <div className="bg-[#1C1C1E] rounded-2xl overflow-hidden">
            {group.items.map((item, index) => (
              <button key={item.id} onClick={() => onOpen(item.id)} className={`w-full flex items-center gap-3 px-4 py-4 text-left hover:bg-[#2C2C2E] transition-colors ${index > 0 ? "border-t border-[#2C2C2E]" : ""}`}>
                <item.icon className="w-5 h-5 text-[#8E8E93]" />
                <span className="text-sm text-white flex-1">{item.label}</span>
                <span className="text-[#48484A]">›</span>
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function App() {
  const [tab, setTab] = useState<Tab>("home");
  const [menuItem, setMenuItem] = useState<string | null>(null);
  const [unread, setUnread] = useState(0);
  const navDepth = useRef(0);
  const mainRef = useRef<HTMLElement | null>(null);
  const scrollPositions = useRef<Record<string, number>>({});
  const viewKey = `${tab}:${menuItem ?? ""}`;

  // Возврат с объявления или из другой вкладки — на то же место прокрутки.
  useEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const positions = scrollPositions.current;
    el.scrollTop = positions[viewKey] ?? 0;
    return () => {
      positions[viewKey] = el.scrollTop;
    };
  }, [viewKey]);

  // Каждый внутриэкранный переход — отдельная запись history, чтобы системная
  // кнопка «Назад» на Android возвращала на предыдущий экран, а не закрывала APK.
  useEffect(() => {
    const initial: NavState = { tab: "home", menuItem: null };
    window.history.replaceState({ [NAV_STATE_KEY]: true, ...initial }, "");

    const onPopState = (event: PopStateEvent) => {
      const state = event.state as (NavState & { [NAV_STATE_KEY]?: boolean }) | null;
      if (navDepth.current > 0) navDepth.current -= 1;
      if (state?.[NAV_STATE_KEY]) {
        setTab(state.tab);
        setMenuItem(state.menuItem);
      } else {
        setTab("home");
        setMenuItem(null);
      }
    };

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Android backButton: есть внутренняя история — назад; иначе свернуть
  // приложение (exitApp — запасной вариант, если minimize недоступен).
  useEffect(() => {
    let disposed = false;
    let removeListener: (() => void) | undefined;

    void (async () => {
      const leaveApp = () => {
        const minimized = CapacitorApp.minimizeApp?.();
        if (minimized) void minimized.catch(() => { void CapacitorApp.exitApp(); });
        else void CapacitorApp.exitApp();
      };

      try {
        const handle = await CapacitorApp.addListener("backButton", () => {
          if (runBackHandlers()) return;
          if (navDepth.current > 0) {
            window.history.back();
            return;
          }
          leaveApp();
        });
        if (disposed) {
          void handle.remove();
          return;
        }
        removeListener = () => { void handle.remove(); };
      } catch {
        // В браузере плагина нет — обычная кнопка «Назад» работает через popstate.
      }
    })();

    return () => {
      disposed = true;
      removeListener?.();
    };
  }, []);

  // Автосинк Авито: 45 с, только когда приложение активно. На Android
  // document.visibilityState в WebView может не меняться, поэтому
  // дополнительно слушаем Capacitor appStateChange. При возврате в
  // приложение синк запускается сразу, а ручной синк сбрасывает backoff.
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    let inFlight = false;
    let failures = 0;
    let active = true;
    let appStateAvailable = false;
    const BASE_MS = 45_000;
    const MAX_MS = 3 * 60_000;

    function schedule(delay: number) {
      if (stopped) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { void tick(); }, delay);
    }

    async function tick() {
      if (stopped) return;
      if (!active || inFlight) {
        schedule(BASE_MS);
        return;
      }
      inFlight = true;
      try {
        await syncAvito();
        failures = 0;
        schedule(BASE_MS);
      } catch {
        failures += 1;
        schedule(Math.min(MAX_MS, BASE_MS * 2 ** Math.min(failures, 4)));
      } finally {
        inFlight = false;
      }
    }

    function setActive(next: boolean) {
      active = next;
      if (next) schedule(0);
      else window.clearTimeout(timer);
    }

    function onVisibilityChange() {
      if (!appStateAvailable) setActive(document.visibilityState === "visible");
    }

    function onSync() {
      failures = 0;
      if (active) schedule(BASE_MS);
    }

    let removeAppState: (() => void) | undefined;
    void (async () => {
      try {
        const state = await CapacitorApp.getState();
        setActive(state.isActive);
        const handle = await CapacitorApp.addListener("appStateChange", ({ isActive }) => {
          setActive(isActive);
        });
        appStateAvailable = true;
        if (stopped) {
          void handle.remove();
          return;
        }
        removeAppState = () => { void handle.remove(); };
      } catch {
        // В браузере плагина нет — остаётся visibilitychange.
      }
    })();

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener(AVITO_SYNC_EVENT, onSync);
    schedule(0);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener(AVITO_SYNC_EVENT, onSync);
      removeAppState?.();
    };
  }, []);

  // Бейдж на «Чатах»: только реальные диалоги Авито, которые ждут ответа.
  // Служебный чат ИИ и закрытые диалоги не считаем.
  useEffect(() => {
    let alive = true;
    async function refresh() {
      const { count } = await supabase
        .from("chats")
        .select("id", { count: "exact", head: true })
        .eq("needs_attention", true)
        .neq("status", "closed")
        .not("avito_chat_id", "is", null);
      if (alive) setUnread(count ?? 0);
    }
    void refresh();
    const onSync = () => { void refresh(); };
    window.addEventListener(AVITO_SYNC_EVENT, onSync);
    const channel = supabase
      .channel("nav-chats-unread")
      .on("postgres_changes", { event: "*", schema: "public", table: "chats" }, () => { void refresh(); })
      .subscribe();
    return () => {
      alive = false;
      window.removeEventListener(AVITO_SYNC_EVENT, onSync);
      void supabase.removeChannel(channel);
    };
  }, []);

  const tabs: { id: Tab; icon: typeof Home; label: string }[] = [
    { id: "home", icon: Home, label: "Главная" },
    { id: "chats", icon: MessageCircle, label: "Чаты" },
    { id: "stock", icon: PackageOpen, label: "Склад" },
    { id: "ai", icon: Sparkles, label: "ИИ" },
    { id: "profile", icon: User, label: "Меню" },
  ];

  const pushNav = useCallback((nextTab: Tab, nextMenu: string | null) => {
    window.history.pushState({ [NAV_STATE_KEY]: true, tab: nextTab, menuItem: nextMenu }, "");
    navDepth.current += 1;
  }, []);

  const openMenu = useCallback((id: string) => {
    pushNav(tab, id);
    setMenuItem(id);
  }, [tab, pushNav]);

  const closeMenu = useCallback(() => {
    if (navDepth.current > 0) window.history.back();
    else setMenuItem(null);
  }, []);

  const selectTab = useCallback((id: Tab) => {
    if (id === tab && menuItem === null) return;
    pushNav(id, null);
    setMenuItem(null);
    setTab(id);
  }, [tab, menuItem, pushNav]);

  // «Открыть чат в приложении» из листа ожидания: сначала показываем вкладку чатов,
  // ChatView забирает сохранённый chatId и открывает диалог.
  useEffect(() => {
    const onOpenChat = () => selectTab("chats");
    window.addEventListener(OPEN_CHAT_EVENT, onOpenChat);
    return () => window.removeEventListener(OPEN_CHAT_EVENT, onOpenChat);
  }, [selectTab]);

  return (
    <div className="min-h-screen bg-black text-white flex justify-center">
      <div className="status-bar-fill" />
      <div className="w-full max-w-md flex flex-col min-h-screen relative">
        <main ref={mainRef} className={`flex-1 overflow-y-auto p-4 app-main${menuItem ? " app-main-with-header" : ""}`}>
          {menuItem ? (() => { const View = tabView(menuItem, () => openMenu("products")); return <View />; })()
            : tab === "home" ? <HomeScreen onOpenChats={() => selectTab("chats")} onOpen={openMenu} />
            : tab === "chats" ? <ChatView />
            : tab === "stock" ? <StockView />
            : tab === "ai" ? <AiHubView onOpenMenu={openMenu} />
            : <ProfileScreen onOpen={openMenu} />}
        </main>
        {menuItem && (
          <div className="fixed left-0 right-0 z-40 max-w-md mx-auto bg-[#1C1C1E] px-4 pb-3 app-header flex items-center gap-3">
            <button onClick={closeMenu} className="text-white text-lg">‹</button>
            <span className="text-sm text-white">{menuGroups.flatMap((g) => g.items).find((i) => i.id === menuItem)?.label ?? ""}</span>
          </div>
        )}
        {!menuItem && (
          <nav className="fixed bottom-0 left-0 right-0 z-40 max-w-md mx-auto bg-[#1C1C1E] border-t border-[#2C2C2E] flex app-bottom-nav">
            {tabs.map(({ id, icon: Icon, label }) => (
              <button key={id} onClick={() => selectTab(id)} className={`flex-1 flex flex-col items-center py-3 gap-1 transition-colors ${tab === id ? "text-[#A855F7]" : "text-[#8E8E93]"}`}>
                <span className="relative">
                  <Icon className="w-6 h-6" />
                  {id === "chats" && unread > 0 && (
                    <span className="absolute -top-1.5 -right-2.5 min-w-[18px] h-[18px] px-1 rounded-full bg-[#FF3B30] text-white text-[10px] font-bold flex items-center justify-center border-2 border-[#1C1C1E]">
                      {unread > 99 ? "99+" : unread}
                    </span>
                  )}
                </span>
                <span className="text-[10px]">{label}</span>
              </button>
            ))}
          </nav>
        )}
      </div>
    </div>
  );
}
export default App;
