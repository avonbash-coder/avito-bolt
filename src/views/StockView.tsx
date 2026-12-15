import { useCallback, useEffect, useState } from "react";
import { Boxes, ClipboardCheck, Plus, ShoppingCart } from "lucide-react";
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
  async function arrival() { const product = products[0]; if (!product) return; await supabase.from("stock_movements").insert({ product_id: product.id, variant_name: "Приход", qty: 1, type: "arrival", diff: 1 }); load(); }
  async function audit() { const product = products[0]; if (!product) return; await supabase.from("stock_movements").insert({ product_id: product.id, variant_name: "Ревизия", qty: 0, type: "audit", diff: 0 }); load(); }
  return (
    <div className="space-y-6">
      <PageHeader title="Склад" subtitle="Остатки по вариантам товаров, приход, ревизия и продажи. Завершённый заказ списывает 1 шт. автоматически — запись «Продажа» видна ниже." actions={<><Button variant="secondary" onClick={arrival}><Plus className="w-4 h-4 inline mr-2" />Приход</Button><Button variant="primary" onClick={audit}><ClipboardCheck className="w-4 h-4 inline mr-2" />Ревизия</Button></>} />
      {loading ? <Loading /> : variants.length ? <Card className="overflow-x-auto p-0"><table className="w-full text-sm"><thead><tr className="text-left text-xs uppercase tracking-wide text-[#8E8E93] border-b border-[#2C2C2E]"><th className="p-4">Товар</th><th className="p-4">Размер</th><th className="p-4">Цвет</th><th className="p-4">Остаток</th><th className="p-4">Цена</th></tr></thead><tbody>{variants.map((variant) => <tr key={variant.id} className="border-b border-[#2C2C2E]"><td className="p-4">{products.find((p) => p.id === variant.product_id)?.name ?? "—"}</td><td className="p-4">{variant.size || "—"}</td><td className="p-4">{variant.color || "—"}</td><td className={`p-4 font-semibold ${variant.quantity === 0 ? "text-[#FF3B30]" : "text-[#00D26A]"}`}>{variant.quantity} шт.</td><td className="p-4">{variant.price ?? "—"} ₽</td></tr>)}</tbody></table></Card> : <EmptyState icon={<Boxes className="w-10 h-10" />} text="Добавьте варианты размеров и расцветок в разделе «Работа с объявлениями»." />}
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
