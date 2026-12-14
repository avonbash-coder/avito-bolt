import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Copy, Eye, Heart, Loader2, RefreshCw, Search, ShoppingBag, SlidersHorizontal, Sparkles, TrendingUp, User } from "lucide-react";
import { avitoApi, generateListing, runAiTool, ApiError } from "@/lib/api";
import { supabase, type Product } from "@/lib/db";
import { Button, Card, EmptyState, Loading } from "@/components/ui";

/** Объявление из Авито (itemsWithStats / items). Поля приходят только те, что отдал API. */
type Listing = { id?: string | number; title?: string; name?: string; price?: number | string; status?: string; views?: number; contacts?: number; favorites?: number; url?: string; [key: string]: unknown };

/** Метаданные загрузки от avito-api (itemsWithStats) — без секретов. */
type LoadMeta = {
  itemCount?: number;
  source?: string;           // из какого поля ответа Авито собрали список: resources / items / array / empty
  statsOk?: boolean;
  statsStatus?: number;
  statsHint?: string;
  userId?: number;
  cabinet?: "main" | "second";
};

type Cabinet = "main" | "second";
type SortMode = "default" | "views" | "priceAsc" | "priceDesc" | "title";

const CABINETS: { id: Cabinet; label: string }[] = [
  { id: "main", label: "Основной" },
  { id: "second", label: "Второй" },
];

// Подписи статусов Авито (core/v1). Вкладка появляется только если статус
// реально пришёл в ответе API.
const STATUS_LABELS: Record<string, string> = {
  active: "Активные",
  paused: "Приостановленные",
  blocked: "Заблокированные",
  incomplete: "Не заполнено",
  archived: "В архиве",
};
const STATUS_ORDER = ["active", "paused", "blocked", "incomplete", "archived"];

const SORT_OPTIONS: { id: SortMode; label: string }[] = [
  { id: "views", label: "Сначала с просмотрами" },
  { id: "priceAsc", label: "Цена ↑" },
  { id: "priceDesc", label: "Цена ↓" },
  { id: "title", label: "По названию" },
];

// ---------- Фото объявления ----------
// Фото берём только из полей, реально пришедших от Авито. Формат изображений
// у /core/v1/items может отличаться (массив строк или объектов), поэтому
// перебираем известные ключи. Ничего не нашли — рисуем нейтральную заглушку.
const IMAGE_URL_KEYS = ["cropUpdatedNet", "cropUpdatedMain", "cropUpdated", "url", "href", "src", "original", "main", "big", "large", "link", "default"];
const IMAGE_CONTAINER_KEYS = ["images", "pictures", "photos", "image", "img", "photo", "avatar", "thumbnails", "thumb"];

function urlFromEntry(entry: unknown, depth = 0): string {
  if (typeof entry === "string") {
    const value = entry.trim();
    return /^https?:\/\//i.test(value) ? value : "";
  }
  if (entry && typeof entry === "object" && depth < 4) {
    const obj = entry as Record<string, unknown>;
    for (const key of IMAGE_URL_KEYS) {
      const found = urlFromEntry(obj[key], depth + 1);
      if (found) return found;
    }
  }
  return "";
}

function extractImageUrl(item: Listing | null): string {
  if (!item) return "";
  for (const key of IMAGE_CONTAINER_KEYS) {
    const found = urlFromEntry(item[key]);
    if (found) return found;
  }
  return "";
}

function num(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function ListingsView() {
  const [items, setItems] = useState<Listing[]>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [selected, setSelected] = useState<Listing | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [productId, setProductId] = useState("");
  const [notes, setNotes] = useState("");
  const [newPrice, setNewPrice] = useState("");
  const [priceBusy, setPriceBusy] = useState(false);
  const [priceResult, setPriceResult] = useState("");
  const [titleBusy, setTitleBusy] = useState(false);
  const [titleResult, setTitleResult] = useState("");
  const [bodyBusy, setBodyBusy] = useState(false);
  const [bodyResult, setBodyResult] = useState("");
  const [listingResult, setListingResult] = useState<{ title: string; body: string } | null>(null);
  const [vasBusy, setVasBusy] = useState(false);
  const [vasInfo, setVasInfo] = useState<string>("");
  const [copied, setCopied] = useState("");
  const [error, setError] = useState("");
  const [meta, setMeta] = useState<LoadMeta | null>(null);
  const [cabinet, setCabinet] = useState<Cabinet>("main");
  const [showDetails, setShowDetails] = useState(false);
  const [query, setQuery] = useState("");
  const [showSort, setShowSort] = useState(false);
  const [sort, setSort] = useState<SortMode>("default");
  const [activeStatus, setActiveStatus] = useState<string | null>(null);
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({});

  const load = useCallback(async (cab: Cabinet = cabinet) => {
    setLoading(true); setMessage(""); setError(""); setSelected(null); setVasInfo(""); setPriceResult(""); setMeta(null); setActiveStatus(null);
    const payload = cab === "second" ? { second: true } : {};
    try {
      // itemsWithStats: объявления + просмотры/контакты за 30 дней одним вызовом.
      // Если функция ещё не развёрнута (старая версия на сервере) — откатываемся на items.
      let result: { data?: unknown };
      try {
        result = await avitoApi<unknown>("itemsWithStats", payload);
      } catch (first) {
        if (first instanceof ApiError && /Неизвестное действие/i.test(first.message)) {
          result = await avitoApi<unknown>("items", payload);
        } else throw first;
      }
      const raw = result.data as
        | { items?: Listing[]; meta?: LoadMeta; resources?: Listing[] }
        | Listing[]
        | null;
      const list: Listing[] = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.items)
          ? raw.items
          : Array.isArray(raw?.resources)
            ? raw.resources
            : [];
      setItems(list);
      setMeta(Array.isArray(raw) ? null : (raw?.meta ?? null));
      if (!list.length) {
        setMessage(`Авито вернуло ответ без объявлений (${CABINETS.find((c) => c.id === cab)?.label ?? ""} кабинет). Чаще всего ключи выпущены на другой кабинет или в нём сейчас нет объявлений. Попробуйте другой кабинет и загляните в «Подробности».`);
        setShowDetails(true);
      }
    } catch (e) {
      const msg = e instanceof ApiError
        ? `${e.message}${e.hint ? `. ${e.hint}` : ""}`
        : "Не удалось получить объявления";
      setError(msg);
      setShowDetails(e instanceof ApiError);
    }
    finally { setLoading(false); }
  }, [cabinet]);

  useEffect(() => { load(cabinet); supabase.from("products").select("*").order("name").then(({ data }) => setProducts(data ?? [])); }, [load, cabinet]);

  // Реальные статусы из ответа Авито: вкладки только для тех, что пришли.
  const statuses = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      const s = String(item.status ?? "").trim().toLowerCase();
      if (s) set.add(s);
    }
    return [...STATUS_ORDER.filter((s) => set.has(s)), ...[...set].filter((s) => !STATUS_ORDER.includes(s))];
  }, [items]);

  const effStatus = activeStatus !== null && statuses.includes(activeStatus) ? activeStatus : statuses[0] ?? null;

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = items;
    if (effStatus) list = list.filter((item) => String(item.status ?? "").trim().toLowerCase() === effStatus);
    if (q) list = list.filter((item) => String(item.title ?? item.name ?? "").toLowerCase().includes(q));
    const arr = [...list];
    if (sort === "views") arr.sort((a, b) => (num(b.views) ?? -1) - (num(a.views) ?? -1));
    if (sort === "priceAsc") arr.sort((a, b) => (num(a.price) ?? Infinity) - (num(b.price) ?? Infinity));
    if (sort === "priceDesc") arr.sort((a, b) => (num(b.price) ?? -1) - (num(a.price) ?? -1));
    if (sort === "title") arr.sort((a, b) => String(a.title ?? a.name ?? "").localeCompare(String(b.title ?? b.name ?? ""), "ru"));
    return arr;
  }, [items, effStatus, query, sort]);

  function pick(item: Listing) {
    setSelected(item);
    const price = num(item.price);
    setNewPrice(price !== null ? String(price) : "");
    setTitleResult(""); setBodyResult(""); setListingResult(null); setVasInfo(""); setPriceResult(""); setError(""); setNotes("");
  }

  async function copy(text: string, tag: string) {
    try { await navigator.clipboard.writeText(text); setCopied(tag); setTimeout(() => setCopied(""), 2000); }
    catch { setError("Браузер не дал доступ к буферу обмена — скопируйте текст вручную."); }
  }

  /** Смена цены: POST /core/v1/items/{id}/update_price через avito-api. */
  async function applyPrice() {
    if (!selected?.id) return;
    const price = Math.round(Number(newPrice));
    if (!Number.isFinite(price) || price <= 0) { setError("Введите положительную цену."); return; }
    if (!window.confirm(`Сменить цену объявления «${selected.title ?? selected.name ?? ""}» на ${price.toLocaleString("ru-RU")} ₽? Изменение сразу появится на Авито.`)) return;
    setPriceBusy(true); setError(""); setPriceResult("");
    try {
      await avitoApi("setPrice", { itemId: selected.id, price });
      setPriceResult(`Цена изменена на ${price.toLocaleString("ru-RU")} ₽. Нажмите «Обновить», чтобы увидеть новые данные.`);
      setItems((prev) => prev.map((item) => (item.id === selected.id ? { ...item, price } : item)));
      setSelected({ ...selected, price });
    } catch (e) { setError(e instanceof Error ? e.message : "Не удалось изменить цену"); }
    finally { setPriceBusy(false); }
  }

  /** Заголовки через ИИ (из товара базы — generate-listing, иначе ai-tools headlines). */
  async function makeTitle() {
    setTitleBusy(true); setError(""); setTitleResult("");
    try {
      if (productId) {
        const listing = await generateListing(productId, undefined);
        setListingResult(listing);
        setTitleResult(listing.title);
      } else {
        setTitleResult(await runAiTool("headlines", { product: selected?.title ?? selected?.name ?? "", queries: notes || "детские трусики" }).then((r) => r.result));
      }
    } catch (e) {
      const msg = e instanceof ApiError && e.hint ? e.hint : e instanceof Error ? e.message : "ИИ не смог составить заголовки";
      setError(msg);
    } finally { setTitleBusy(false); }
  }

  /** Описание через ИИ (uniquify по текущему названию + заметкам). */
  async function makeBody() {
    setBodyBusy(true); setError(""); setBodyResult("");
    try {
      const source = `${selected?.title ?? selected?.name ?? ""}. ${notes}`.trim();
      setBodyResult((await runAiTool("uniquify", { text: source })).result);
    } catch (e) {
      const msg = e instanceof ApiError && e.hint ? e.hint : e instanceof Error ? e.message : "ИИ не смог составить описание";
      setError(msg);
    } finally { setBodyBusy(false); }
  }

  /** Цены услуг продвижения (VAS) — только чтение, без применения. */
  async function showVas() {
    if (!selected?.id) return;
    setVasBusy(true); setError(""); setVasInfo("");
    try {
      const result = await avitoApi<unknown>("vasPrices", { itemId: selected.id });
      setVasInfo(JSON.stringify(result.data ?? result, null, 2).slice(0, 4000));
    } catch (e) {
      setError(`Цены услуг получить не удалось: ${e instanceof Error ? e.message : "ошибка"}`);
    } finally { setVasBusy(false); }
  }

  return (
    <div className="space-y-4">
      {/* Шапка: по центру заголовок, по краям — кабинеты и «Обновить» */}
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 pt-1">
        <div className="flex gap-1.5">
          {CABINETS.map((c) => (
            <button key={c.id} onClick={() => setCabinet(c.id)} disabled={loading}
              className={`text-[11px] px-2.5 py-1.5 rounded-full whitespace-nowrap transition-colors ${cabinet === c.id ? "bg-[#A855F7] text-white" : "bg-[#1C1C1E] text-[#8E8E93]"}`}>
              {c.label}
            </button>
          ))}
        </div>
        <h1 className="text-xl font-bold text-white whitespace-nowrap">Мои объявления</h1>
        <div className="flex justify-end">
          <button onClick={() => load(cabinet)} disabled={loading} title="Обновить" aria-label="Обновить"
            className="w-9 h-9 rounded-full bg-[#242426] flex items-center justify-center text-white disabled:opacity-50">
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Вкладки статусов — только для статусов, реально пришедших из Авито */}
      {items.length > 0 && statuses.length > 0 && (
        <div className="flex gap-5 overflow-x-auto border-b border-[#2C2C2E]">
          {statuses.map((s) => (
            <button key={s} onClick={() => setActiveStatus(s)}
              className={`pb-2 pt-1 text-sm whitespace-nowrap border-b-2 -mb-px transition-colors ${effStatus === s ? "text-white border-white font-medium" : "text-[#8E8E93] border-transparent"}`}>
              {STATUS_LABELS[s] ?? s}
            </button>
          ))}
        </div>
      )}

      {/* Поиск и сортировка */}
      <div className="flex items-center gap-2">
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[#8E8E93]" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Поиск"
            className="w-full rounded-xl bg-[#242426] pl-9 pr-3 py-2.5 text-sm text-white outline-none placeholder:text-[#8E8E93] focus:ring-2 focus:ring-[#A855F7]/40" />
        </div>
        <button onClick={() => setShowSort((v) => !v)} title="Сортировка" aria-label="Сортировка"
          className={`w-[46px] h-[46px] shrink-0 rounded-xl bg-[#242426] flex items-center justify-center transition-colors ${showSort || sort !== "default" ? "text-[#A855F7]" : "text-white"}`}>
          <SlidersHorizontal className="w-5 h-5" />
        </button>
      </div>
      {showSort && (
        <div className="flex flex-wrap gap-2">
          {SORT_OPTIONS.map((o) => (
            <button key={o.id} onClick={() => setSort(o.id)}
              className={`text-xs px-3 py-1.5 rounded-full border transition-colors ${sort === o.id ? "bg-[#A855F7]/20 border-[#A855F7] text-white" : "bg-[#1C1C1E] border-[#2C2C2E] text-[#8E8E93]"}`}>
              {o.label}
            </button>
          ))}
          {sort !== "default" && (
            <button onClick={() => setSort("default")} className="text-xs px-3 py-1.5 rounded-full bg-[#1C1C1E] border border-[#2C2C2E] text-[#8E8E93]">
              Сбросить
            </button>
          )}
        </div>
      )}

      {message && <p className="rounded-xl bg-[#2C2C2E] text-[#8E8E93] p-3 text-sm">{message}</p>}
      {error && <p className="rounded-xl bg-[#3A1C1C] text-[#FF6B5E] p-3 text-sm">{error}</p>}

      {showDetails && (
        <details className="bg-[#1C1C1E] border border-[#2C2C2E] rounded-xl p-3 text-xs text-[#8E8E93]">
          <summary className="cursor-pointer select-none text-[#A855F7]">Подробности последней загрузки</summary>
          <div className="mt-2 space-y-1">
            <p>Кабинет: {CABINETS.find((c) => c.id === cabinet)?.label}</p>
            <p>Эндпоинт: https://api.avito.ru/core/v1/items (без user_id — как в рабочем старом приложении)</p>
            {meta ? (
              <pre className="bg-[#0F0F10] border border-[#2C2C2E] rounded-lg p-2 overflow-auto max-h-48 whitespace-pre-wrap">{JSON.stringify(meta, null, 2)}</pre>
            ) : (
              <p>Сервер вернул список без метаданных — вероятно, ещё не развёрнута новая версия функции avito-api.</p>
            )}
            <p>Ключи никогда не показываются здесь: они остаются в Supabase Secrets.</p>
          </div>
        </details>
      )}

      {/* Список объявлений: только поля, пришедшие из API */}
      {loading ? <Loading /> : visible.length ? (
        <div className="grid gap-2">
          {visible.map((item, index) => {
            const key = String(item.id ?? `idx-${index}`);
            const isSelected = selected?.id !== undefined && item.id === selected.id;
            const photo = extractImageUrl(item);
            const price = num(item.price);
            const views = num(item.views);
            const contacts = num(item.contacts);
            const favorites = num(item.favorites);
            const statusKey = String(item.status ?? "").trim().toLowerCase();
            return (
              <button key={key} onClick={() => pick(item)}
                className={`w-full text-left bg-[#1C1C1E] rounded-2xl p-3 flex gap-3 border-2 transition-colors ${isSelected ? "border-[#A855F7]" : "border-transparent"}`}>
                <div className="w-24 h-24 rounded-2xl overflow-hidden bg-[#2C2C2E] flex items-center justify-center shrink-0">
                  {photo && !brokenImages[key]
                    ? <img src={photo} alt="" loading="lazy" className="w-full h-full object-cover" onError={() => setBrokenImages((prev) => ({ ...prev, [key]: true }))} />
                    : <ShoppingBag className="w-7 h-7 text-[#48484A]" />}
                </div>
                <div className="flex-1 min-w-0 flex flex-col">
                  <h3 className="text-sm font-semibold text-white leading-snug line-clamp-2">{item.title ?? item.name ?? "Без названия"}</h3>
                  {price !== null && <p className="text-[20px] font-bold text-white mt-1 leading-tight">{price.toLocaleString("ru-RU")} ₽</p>}
                  {(views !== null || contacts !== null || favorites !== null) && (
                    <div className="flex items-center gap-3.5 mt-auto pt-1.5 text-xs text-[#8E8E93]">
                      {views !== null && <span className="flex items-center gap-1"><Eye className="w-3.5 h-3.5" />{views.toLocaleString("ru-RU")}</span>}
                      {contacts !== null && <span className="flex items-center gap-1"><User className="w-3.5 h-3.5" />{contacts.toLocaleString("ru-RU")}</span>}
                      {favorites !== null && <span className="flex items-center gap-1"><Heart className="w-3.5 h-3.5" />{favorites.toLocaleString("ru-RU")}</span>}
                    </div>
                  )}
                  {statusKey && (
                    <span className="mt-1.5 self-start text-[10px] px-2 py-0.5 rounded-full bg-[#2C2C2E] text-[#8E8E93]">{STATUS_LABELS[statusKey] ?? statusKey}</span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      ) : (
        <EmptyState
          icon={<ShoppingBag className="w-10 h-10" />}
          text={items.length ? "Ничего не найдено по вашему запросу." : "Нет объявлений. Нажмите «Обновить» или проверьте доступ к Авито."}
        />
      )}

      {!loading && <p className="text-center text-[11px] text-[#48484A]">Новые объявления создаются в кабинете Авито</p>}

      {/* Панель работы с выбранным объявлением (реальные функции API) */}
      {selected && (
        <>
          <Card className="space-y-4 border border-[#A855F7]/40">
            <h3 className="font-medium text-white">Выбрано: {selected.title ?? selected.name ?? "Без названия"}</h3>

            <div className="space-y-2">
              <span className="label">Цена (сейчас {num(selected.price) !== null ? `${num(selected.price)!.toLocaleString("ru-RU")} ₽` : "не передана Авито"})</span>
              <div className="flex gap-2">
                <input value={newPrice} onChange={(e) => setNewPrice(e.target.value)} inputMode="numeric" placeholder="Новая цена, ₽" className="field w-44" />
                <Button variant="primary" onClick={applyPrice} disabled={priceBusy}>
                  {priceBusy ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : null}Сменить цену
                </Button>
              </div>
              {priceResult && <p className="text-sm text-[#00D26A]">{priceResult}</p>}
            </div>

            <div className="space-y-2">
              <span className="label">Заметки для ИИ (поисковые запросы, особенности товара)</span>
              <textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Например: хлопок, размеры 80–110, для приучения к горшку" className="field min-h-20" />
              <div className="flex flex-wrap gap-2">
                <label className="flex items-center gap-2 text-xs text-[#8E8E93]">
                  Товар из базы:
                  <select value={productId} onChange={(e) => setProductId(e.target.value)} className="field w-auto">
                    <option value="">— не выбран —</option>
                    {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </label>
                <Button variant="secondary" onClick={makeTitle} disabled={titleBusy}>
                  {titleBusy ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Sparkles className="w-4 h-4 inline mr-2" />}
                  {productId ? "Объявление из товара" : "Заголовки (10 шт.)"}
                </Button>
                <Button variant="secondary" onClick={makeBody} disabled={bodyBusy}>
                  {bodyBusy ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Sparkles className="w-4 h-4 inline mr-2" />}Описание (ИИ)
                </Button>
              </div>
            </div>

            {listingResult && (
              <div className="space-y-3 bg-[#2C2C2E] rounded-xl p-4">
                <p className="text-xs text-[#8E8E93]">Персональное объявление из товара базы (generate-listing)</p>
                <div>
                  <p className="label mb-1">Заголовок</p>
                  <p className="text-sm text-white whitespace-pre-wrap">{listingResult.title}</p>
                  <Button variant="secondary" onClick={() => copy(listingResult.title, "lt")} className="mt-2">
                    {copied === "lt" ? <Check className="w-4 h-4 inline mr-2 text-[#00D26A]" /> : <Copy className="w-4 h-4 inline mr-2" />}{copied === "lt" ? "Скопировано" : "Скопировать заголовок"}
                  </Button>
                </div>
                <div>
                  <p className="label mb-1">Текст</p>
                  <p className="text-sm text-white whitespace-pre-wrap">{listingResult.body}</p>
                  <Button variant="secondary" onClick={() => copy(`${listingResult.title}\n\n${listingResult.body}`, "lb")} className="mt-2">
                    {copied === "lb" ? <Check className="w-4 h-4 inline mr-2 text-[#00D26A]" /> : <Copy className="w-4 h-4 inline mr-2" />}{copied === "lb" ? "Скопировано" : "Скопировать всё"}
                  </Button>
                </div>
              </div>
            )}

            {titleResult && !listingResult && (
              <div className="bg-[#2C2C2E] rounded-xl p-4">
                <p className="label mb-1">Варианты заголовков</p>
                <p className="text-sm text-white whitespace-pre-wrap">{titleResult}</p>
                <Button variant="secondary" onClick={() => copy(titleResult, "t")} className="mt-2">
                  {copied === "t" ? <Check className="w-4 h-4 inline mr-2 text-[#00D26A]" /> : <Copy className="w-4 h-4 inline mr-2" />}{copied === "t" ? "Скопировано" : "Скопировать"}
                </Button>
              </div>
            )}

            {bodyResult && (
              <div className="bg-[#2C2C2E] rounded-xl p-4">
                <p className="label mb-1">Описание</p>
                <p className="text-sm text-white whitespace-pre-wrap">{bodyResult}</p>
                <Button variant="secondary" onClick={() => copy(bodyResult, "b")} className="mt-2">
                  {copied === "b" ? <Check className="w-4 h-4 inline mr-2 text-[#00D26A]" /> : <Copy className="w-4 h-4 inline mr-2" />}{copied === "b" ? "Скопировано" : "Скопировать"}
                </Button>
              </div>
            )}

            <div className="space-y-2">
              <span className="label flex items-center gap-2"><TrendingUp className="w-4 h-4 text-[#A855F7]" />Услуги продвижения</span>
              <Button variant="secondary" onClick={showVas} disabled={vasBusy}>
                {vasBusy ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : null}Показать цены услуг
              </Button>
              {vasInfo && <pre className="text-xs text-[#8E8E93] bg-[#0F0F10] border border-[#2C2C2E] rounded-lg p-3 overflow-auto max-h-56">{vasInfo}</pre>}
              <p className="text-xs text-[#8E8E93]">
                API Авито позволяет применять услуги (списание денег с кабинета) — помощник показывает только цены. Включайте услуги вручную в приложении Авито, чтобы не тратить бюджет случайно.
              </p>
            </div>
          </Card>

          <Card className="flex gap-3">
            <Sparkles className="w-5 h-5 text-[#A855F7] shrink-0" />
            <div>
              <p className="font-medium text-white">Честно про ограничения API</p>
              <p className="text-sm text-[#8E8E93] mt-1">
                Создание новых объявлений через официальное API Авито закрыто. Тексты генерируются здесь — скопируйте и публикуйте вручную. Цена меняется напрямую через API (update_price).
              </p>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
export default ListingsView;
