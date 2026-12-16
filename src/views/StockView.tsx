import { useCallback, useEffect, useMemo, useState } from "react";
import { Boxes, ClipboardCheck, Loader2, Plus, ShoppingCart } from "lucide-react";
import { supabase, type Product, type ProductVariant, type StockMovement } from "@/lib/db";
import { Button, Card, EmptyState, Loading, PageHeader } from "@/components/ui";

// Плашки размеров для быстрого заказа: буква размера + значение размера.
// 90/100/110 — это размер/рост, а НЕ цена: знака ₽ на плашках нет.
// Цена товара выводится отдельно — в таблице вариантов выше (колонка «Цена»).
// Неактивная плашка — #2C2C2E, выбранная — с фиолетовой рамкой #A855F7.
const SIZE_TILES: { size: string; value: string }[] = [
  { size: "S", value: "90" },
  { size: "M", value: "100" },
  { size: "L", value: "110" },
];

// Типы движений склада: 'sale' появляется автоматически при завершении
// заказа (триггер), 'writeoff' — зарезервировано под брак/порчу.
const MOVE_LABELS: Record<string, string> = {
  arrival: "Приход",
  audit: "Ревизия",
  sale: "Продажа",
  writeoff: "Списание",
};

function StockView() {
  const [variants, setVariants] = useState<ProductVariant[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [moves, setMoves] = useState<StockMovement[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedSize, setSelectedSize] = useState("M");
  const [cartCount, setCartCount] = useState(1);
  // Операция по конкретному варианту (пункт 6.4): приход и ревизия
  // привязываются к variant_id — остаток меняется именно у выбранного
  // размера/цвета, а не у «первого попавшегося» варианта товара.
  const [opVariantId, setOpVariantId] = useState("");
  const [opQty, setOpQty] = useState("1");
  const [opType, setOpType] = useState<"arrival" | "audit">("arrival");
  const [opBusy, setOpBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    const [v, p, m] = await Promise.all([
      supabase.from("product_variants").select("*").order("size"),
      supabase.from("products").select("*"),
      supabase.from("stock_movements").select("*").order("created_at", { ascending: false }).limit(20),
    ]);
    setVariants(v.data ?? []); setProducts(p.data ?? []); setMoves(m.data ?? []);
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const variantById = useMemo(() => new Map(variants.map((v) => [v.id, v])), [variants]);

  /** Приход/ревизия по выбранному варианту: движение склада с variant_id. */
  async function applyOperation() {
    setError(""); setNotice("");
    const variant = variantById.get(opVariantId);
    const qty = Number(opQty.replace(",", "."));
    if (!variant) { setError("Выберите товар и вариант (размер/цвет) — операция привязывается к конкретному варианту."); return; }
    if (!Number.isFinite(qty) || qty < 0 || (opType === "arrival" && qty <= 0)) {
      setError(opType === "arrival" ? "Количество должно быть больше нуля." : "Укажите фактический остаток (0 и больше).");
      return;
    }
    setOpBusy(true);
    try {
      const product = productById.get(variant.product_id);
      const label = `${product?.name ?? "Товар"} · ${variant.size || "—"} / ${variant.color || "—"}`;
      if (opType === "arrival") {
        // Приход: +qty к остатку варианта, движение type 'arrival' (diff = +qty).
        const { error: upErr } = await supabase
          .from("product_variants").update({ quantity: variant.quantity + qty }).eq("id", variant.id);
        if (upErr) throw upErr;
        const { error: mvErr } = await supabase.from("stock_movements").insert({
          product_id: variant.product_id,
          variant_id: variant.id,
          variant_name: `Приход: ${label}`,
          qty,
          type: "arrival",
          diff: qty,
        });
        if (mvErr) throw mvErr;
        setNotice(`Приход +${qty} шт. записан для «${label}» — остаток стал ${variant.quantity + qty} шт.`);
      } else {
        // Ревизия: факт = qty; расхождение пишем движением 'audit', остаток = факт.
        const diff = qty - variant.quantity;
        const { error: upErr } = await supabase
          .from("product_variants").update({ quantity: qty }).eq("id", variant.id);
        if (upErr) throw upErr;
        const { error: mvErr } = await supabase.from("stock_movements").insert({
          product_id: variant.product_id,
          variant_id: variant.id,
          variant_name: `Ревизия: ${label}`,
          qty,
          type: "audit",
          diff,
        });
        if (mvErr) throw mvErr;
        setNotice(`Ревизия «${label}»: было ${variant.quantity} шт., стало ${qty} шт. (расхождение ${diff > 0 ? `+${diff}` : diff}).`);
      }
      setOpQty(opType === "arrival" ? "1" : "");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось записать операцию");
    } finally {
      setOpBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader title="Склад" subtitle="Остатки по вариантам товаров, приход, ревизия и продажи. Завершённый заказ списывает 1 шт. автоматически — запись «Продажа» видна ниже." />
      {loading ? <Loading /> : variants.length ? <Card className="overflow-x-auto p-0"><table className="w-full text-sm"><thead><tr className="text-left text-xs uppercase tracking-wide text-[#8E8E93] border-b border-[#2C2C2E]"><th className="p-4">Товар</th><th className="p-4">Размер</th><th className="p-4">Цвет</th><th className="p-4">Остаток</th><th className="p-4">Цена</th></tr></thead><tbody>{variants.map((variant) => <tr key={variant.id} className="border-b border-[#2C2C2E]"><td className="p-4">{productById.get(variant.product_id)?.name ?? "—"}</td><td className="p-4">{variant.size || "—"}</td><td className="p-4">{variant.color || "—"}</td><td className={`p-4 font-semibold ${variant.quantity === 0 ? "text-[#FF3B30]" : "text-[#00D26A]"}`}>{variant.quantity} шт.</td><td className="p-4">{variant.price ?? "—"} ₽</td></tr>)}</tbody></table></Card> : <EmptyState icon={<Boxes className="w-10 h-10" />} text="Добавьте варианты размеров и расцветок в разделе «Работа с объявлениями»." />}

      <Card>
        <h3 className="font-medium">Операция по варианту</h3>
        <p className="text-xs text-[#8E8E93] mt-1">
          Приход добавляет количество к остатку выбранного размера/цвета; ревизия ставит остаток по факту и пишет расхождение. Каждая операция привязана к варианту (variant_id) — это виден раздел «Возвраты» и автосписание заказов.
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <div className="flex gap-2">
            <button type="button" onClick={() => { setOpType("arrival"); setOpQty("1"); }}
              className={`px-4 py-2 rounded-full text-sm transition-colors ${opType === "arrival" ? "bg-[#A855F7] text-white font-medium" : "bg-[#2C2C2E] text-[#8E8E93] hover:text-white"}`}>
              <Plus className="w-4 h-4 inline mr-1" />Приход
            </button>
            <button type="button" onClick={() => { setOpType("audit"); setOpQty(""); }}
              className={`px-4 py-2 rounded-full text-sm transition-colors ${opType === "audit" ? "bg-[#A855F7] text-white font-medium" : "bg-[#2C2C2E] text-[#8E8E93] hover:text-white"}`}>
              <ClipboardCheck className="w-4 h-4 inline mr-1" />Ревизия
            </button>
          </div>
          <select value={opVariantId} onChange={(e) => setOpVariantId(e.target.value)} className="field flex-1 min-w-52">
            <option value="">Товар и вариант (размер / цвет)…</option>
            {variants.map((variant) => (
              <option key={variant.id} value={variant.id}>
                {productById.get(variant.product_id)?.name ?? "Товар"} · {variant.size || "—"} / {variant.color || "—"} · {variant.quantity} шт
              </option>
            ))}
          </select>
          <input value={opQty} onChange={(e) => setOpQty(e.target.value)} inputMode="numeric"
            placeholder={opType === "arrival" ? "Сколько пришло, шт." : "Факт. остаток, шт."}
            className="field w-44" />
          <Button variant="primary" onClick={() => void applyOperation()} disabled={opBusy}>
            {opBusy ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : null}
            {opType === "arrival" ? "Записать приход" : "Записать ревизию"}
          </Button>
        </div>
        {notice && <p className="rounded-xl bg-[#0F2B1D] border border-[#1E4D35] text-[#00D26A] text-sm p-3 mt-3">{notice}</p>}
        {error && <p className="rounded-xl bg-[#3A1C1C] text-[#FF6B5E] text-sm p-3 mt-3">{error}</p>}
      </Card>

      <Card>
        <h3 className="font-medium">Быстрый заказ по размеру</h3>
        <p className="text-xs text-[#8E8E93] mt-1">Буква — размер, цифра под ней — размер/рост (90/100/110), без цены. Цена — в таблице выше. Добавьте в корзину кнопкой-счётчиком.</p>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          {SIZE_TILES.map((tile) => {
            const selected = selectedSize === tile.size;
            return (
              <button
                key={tile.size}
                type="button"
                onClick={() => setSelectedSize(tile.size)}
                aria-pressed={selected}
                className={`w-16 h-16 rounded-xl flex flex-col items-center justify-center transition ${selected ? "bg-[#2C2C2E] border-2 border-[#A855F7] text-white" : "bg-[#2C2C2E] border-2 border-transparent text-[#8E8E93] hover:text-white"}`}
              >
                <span className="text-base font-semibold leading-none">{tile.size}</span>
                <span className="text-[11px] mt-1 leading-none">{tile.value}</span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setCartCount((count) => count + 1)}
            className="ml-auto h-12 px-5 rounded-full bg-[#A855F7] text-white text-sm font-medium flex items-center gap-2 hover:bg-[#9333EA] transition-colors"
          >
            <ShoppingCart className="w-4 h-4" />
            <span className="font-semibold">{cartCount}</span> В корзине +
          </button>
        </div>
      </Card>
      <Card>
        <h3 className="font-medium">Последние операции</h3>
        {moves.length ? <div className="mt-3 space-y-2">{moves.map((move) => <div key={move.id} className="flex justify-between text-sm"><span>{MOVE_LABELS[move.type] ?? move.type} · {move.variant_name}</span><span className="text-[#8E8E93]">{move.diff > 0 ? `+${move.diff}` : move.diff} шт.</span></div>)}</div> : <p className="text-sm text-[#8E8E93] mt-3">Операций пока нет.</p>}
      </Card>
    </div>
  );
}
export default StockView;
