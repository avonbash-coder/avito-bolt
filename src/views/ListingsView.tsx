import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Eye, Loader2, MessageCircle, RefreshCw, ShoppingBag, Sparkles, TrendingUp } from "lucide-react";
import { avitoApi, generateListing, runAiTool, ApiError } from "@/lib/api";
import { supabase, type Product } from "@/lib/db";
import { Button, Card, EmptyState, Loading, PageHeader, StatTile } from "@/components/ui";

type Listing = { id?: string | number; title?: string; name?: string; price?: number; status?: string; views?: number; contacts?: number; favorites?: number; url?: string };

/** Метаданные загрузки от avito-api (itemsWithStats) — без секретов. */
type LoadMeta = {
  itemCount?: number;
  source?: string;           // из какого поля ответа Авито собрали список: resources / items / array / empty
  statsOk?: boolean;
  statsStatus?: number;
  statsHint?: string;
  userId?: number;           // user id кабинета, определённый через /core/v1/accounts/self
  cabinet?: "main" | "second";
};

type Cabinet = "main" | "second";
const CABINET_LABELS: Record<Cabinet, string> = { main: "Основной кабинет", second: "Второй кабинет" };

const STATUS_LABELS: Record<string, string> = { active: "Активно", paused: "Приостановлено", blocked: "Заблокировано", archived: "В архиве", incomplete: "Не заполнено" };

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

  const load = useCallback(async (cab: Cabinet = cabinet) => {
    setLoading(true); setMessage(""); setError(""); setSelected(null); setVasInfo(""); setPriceResult(""); setMeta(null);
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
        setMessage(`Авито вернуло ответ без объявлений (кабинет: ${CABINET_LABELS[cab]}). Чаще всего ключи выпущены на другой кабинет или в нём сейчас нет объявлений. Попробуйте другой кабинет и загляните в «Подробности».`);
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

  function pick(item: Listing) {
    setSelected(item);
    setNewPrice(item.price ? String(item.price) : "");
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
      setPriceResult(`Цена изменена на ${price.toLocaleString("ru-RU")} ₽. Обновите список, чтобы увидеть новые данные.`);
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

  const active = items.filter((item) => item.status === "active" || !item.status).length;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Работа с объявлениями"
        subtitle="Выберите объявление из Авито: смените цену по официальному API, сгенерируйте заголовки и описание с ИИ, посмотрите цены услуг продвижения."
        actions={<Button variant="secondary" onClick={() => load(cabinet)} disabled={loading}><RefreshCw className="w-4 h-4 inline mr-2" />Обновить</Button>}
      />

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-[#8E8E93]">Кабинет:</span>
        {(Object.keys(CABINET_LABELS) as Cabinet[]).map((cab) => (
          <button key={cab} onClick={() => setCabinet(cab)} disabled={loading}
            className={`text-xs px-3 py-1.5 rounded-full border transition-colors ${cabinet === cab ? "bg-[#A855F7]/20 border-[#A855F7] text-white" : "bg-[#1C1C1E] border-[#2C2C2E] text-[#8E8E93]"}`}>
            {CABINET_LABELS[cab]}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatTile label="Объявлений получено" value={String(items.length)} />
        <StatTile label="Активных" value={String(active)} />
        <StatTile label="Просмотров" value={String(items.reduce((sum, item) => sum + (item.views ?? 0), 0))} />
        <StatTile label="Контактов" value={String(items.reduce((sum, item) => sum + (item.contacts ?? 0), 0))} />
      </div>

      {message && <p className="rounded-xl bg-[#2C2C2E] text-[#8E8E93] p-3 text-sm">{message}</p>}
      {error && <p className="rounded-xl bg-[#3A1C1C] text-[#FF6B5E] p-3 text-sm">{error}</p>}

      {showDetails && (
        <details className="bg-[#1C1C1E] border border-[#2C2C2E] rounded-xl p-3 text-xs text-[#8E8E93]">
          <summary className="cursor-pointer select-none text-[#A855F7]">Подробности последней загрузки</summary>
          <div className="mt-2 space-y-1">
            <p>Кабинет: {CABINET_LABELS[cabinet]}</p>
            <p>Эндпоинт: https://api.avito.ru/core/v1/items (без user_id — как в рабочем старом приложении)</p>
            {meta ? (
              <pre className="bg-[#0F0F10] border border-[#2C2C2E] rounded-lg p-2 overflow-auto max-h-48 whitespace-pre-wrap">{JSON.stringify(meta, null, 2)}</pre>
            ) : (
              <p>Сервер вернул список без метаданных — вероятно, ещё не развёрнута новая версия функции avito-api (см. команды деплоя в чате).</p>
            )}
            <p>Ключи никогда не показываются здесь: они остаются в Supabase Secrets.</p>
          </div>
        </details>
      )}

      {loading ? <Loading /> : items.length ? (
        <div className="grid gap-3">
          {items.map((item, index) => {
            const isSelected = selected?.id !== undefined && item.id === selected.id;
            return (
              <button key={String(item.id ?? index)} onClick={() => pick(item)}
                className={`text-left bg-[#1C1C1E] rounded-2xl p-4 flex items-center gap-4 border-2 transition-colors ${isSelected ? "border-[#A855F7]" : "border-transparent"}`}>
                <div className="w-12 h-12 rounded-xl bg-[#2C2C2E] flex items-center justify-center text-[#8E8E93] shrink-0"><ShoppingBag className="w-5 h-5" /></div>
                <div className="flex-1 min-w-0">
                  <h3 className="font-medium text-white truncate">{item.title ?? item.name ?? "Без названия"}</h3>
                  <p className="text-sm text-[#8E8E93] mt-1">{item.price ? `${item.price.toLocaleString("ru-RU")} ₽` : "Цена не передана Авито"} · {STATUS_LABELS[String(item.status)] ?? item.status ?? "Статус не передан"}</p>
                </div>
                <div className="text-right text-sm text-[#8E8E93] shrink-0">
                  <p><Eye className="w-4 h-4 inline mr-1" />{item.views ?? "—"}</p>
                  <p className="text-xs mt-1"><MessageCircle className="w-3.5 h-3.5 inline mr-1" />{item.contacts ?? "—"}</p>
                </div>
              </button>
            );
          })}
        </div>
      ) : (
        <EmptyState icon={<ShoppingBag className="w-10 h-10" />} text={message || "Нажмите «Обновить», чтобы загрузить объявления из Авито."} />
      )}

      {selected && (
        <>
          <Card className="space-y-4 border border-[#A855F7]/40">
            <h3 className="font-medium text-white">Выбрано: {selected.title ?? selected.name ?? "Без названия"}</h3>

            <div className="space-y-2">
              <span className="label">Цена (сейчас {selected.price ? `${selected.price.toLocaleString("ru-RU")} ₽` : "не передана"})</span>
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
