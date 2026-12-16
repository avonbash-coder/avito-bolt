import { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Loader2, Plus, RotateCcw } from "lucide-react";
import { supabase, type Product, type ProductVariant, type ReturnRow } from "@/lib/db";
import { Button, Card, EmptyState, Loading, PageHeader } from "@/components/ui";

type Filter = "all" | "received" | "processed";

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "Все" },
  { id: "received", label: "Получен" },
  { id: "processed", label: "Обработан" },
];

function ReturnsView() {
  const [rows, setRows] = useState<ReturnRow[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<ProductVariant[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<Filter>("all");
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [form, setForm] = useState({ order_ref: "", buyer_name: "", reason: "", amount: "", variant_id: "" });
  // id возвратов, которые уже отправлены на склад в этой сессии (защита от двойной записи)
  const [returnedIds, setReturnedIds] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    setLoading(true);
    const [r, p, v] = await Promise.all([
      supabase.from("returns_tbl").select("*").order("created_at", { ascending: false }),
      supabase.from("products").select("*").order("name"),
      supabase.from("product_variants").select("*").order("size"),
    ]);
    if (r.error) setError(r.error.message);
    setRows(r.data ?? []);
    setProducts(p.data ?? []);
    setVariants(v.data ?? []);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const filtered = useMemo(() => (filter === "all" ? rows : rows.filter((r) => r.status === filter)), [rows, filter]);
  const receivedCount = rows.filter((r) => r.status === "received").length;
  const processedCount = rows.filter((r) => r.status === "processed").length;
  const totalAmount = rows.reduce((sum, r) => sum + (r.amount ?? 0), 0);

  async function add() {
    if (!form.buyer_name.trim()) { setError("Укажите имя покупателя."); return; }
    setSaving(true); setError("");
    const { error } = await supabase.from("returns_tbl").insert({
      order_ref: form.order_ref.trim(),
      buyer_name: form.buyer_name.trim(),
      reason: form.reason.trim(),
      amount: Number(form.amount) || 0,
      status: "received",
      // Пункт 6.4: возврат привязан к конкретному варианту товара (размер/цвет).
      variant_id: form.variant_id || null,
    });
    setSaving(false);
    if (error) { setError(error.message); return; }
    setForm({ order_ref: "", buyer_name: "", reason: "", amount: "", variant_id: "" });
    setShowForm(false);
    load();
  }

  /** Возврат на склад (пункт 6.4): если у возврата указан variant_id —
   *  остаток +1 именно этого варианта; иначе — прежний поиск по названию. */
  async function returnToStock(row: ReturnRow) {
    if (returnedIds.has(row.id)) return;
    setBusyId(row.id); setError(""); setNotice("");
    try {
      const linked = row.variant_id ? variants.find((v) => v.id === row.variant_id) : undefined;
      if (linked) {
        // Возврат с привязкой к варианту: +1 шт. точно этому размеру/цвету.
        const { error: upErr } = await supabase
          .from("product_variants").update({ quantity: linked.quantity + 1 }).eq("id", linked.id);
        if (upErr) throw upErr;
        const { error: mvErr } = await supabase.from("stock_movements").insert({
          product_id: linked.product_id,
          variant_id: linked.id,
          variant_name: `Возврат: ${productById.get(linked.product_id)?.name ?? "Товар"} · ${linked.size || "—"} / ${linked.color || "—"}`,
          qty: 1,
          type: "arrival",
          diff: 1,
        });
        if (mvErr) throw mvErr;
        setNotice(`Возврат ${row.order_ref || row.buyer_name} отправлен на склад: остаток варианта стал ${linked.quantity + 1} шт., запись с привязкой к варианту — в «Складе».`);
      } else {
        // Прежний путь: поиск товара по названию (order_ref → item_title → товар).
        let title = row.order_ref;
        if (row.order_ref) {
          const { data: order } = await supabase.from("orders").select("item_title").eq("external_id", row.order_ref).maybeSingle();
          if (order?.item_title) title = order.item_title;
        }
        const { data: product } = await supabase
          .from("products").select("id, name").ilike("name", title).limit(1).maybeSingle();
        await supabase.from("stock_movements").insert({
          product_id: product?.id ?? null,
          variant_name: `Возврат: ${row.order_ref || row.buyer_name}`,
          qty: 1,
          type: "arrival",
          diff: 1,
        });
        if (product) {
          const { data: variant } = await supabase
            .from("product_variants").select("id, quantity").eq("product_id", product.id).order("created_at").limit(1).maybeSingle();
          if (variant) await supabase.from("product_variants").update({ quantity: variant.quantity + 1 }).eq("id", variant.id);
        }
        setNotice(product
          ? `Возврат ${row.order_ref || row.buyer_name} отправлен на склад: остаток варианта увеличен на 1, запись добавлена в «Склад».`
          : `Возврат ${row.order_ref || row.buyer_name} отправлен на склад: запись добавлена в «Склад» (товар в базе не найден — остаток не менялся).`);
      }
      await supabase.from("returns_tbl").update({ status: "processed" }).eq("id", row.id);
      setReturnedIds((prev) => new Set(prev).add(row.id));
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось вернуть на склад");
    } finally {
      setBusyId(null);
    }
  }

  /** Смена статуса вручную. received → processed через список = отправка на склад. */
  async function changeStatus(row: ReturnRow, status: "received" | "processed") {
    if (status === "processed" && row.status === "received") { await returnToStock(row); return; }
    await supabase.from("returns_tbl").update({ status }).eq("id", row.id);
    load();
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title="Возвраты"
        subtitle="Заказы, вернувшиеся от покупателей. «Обработан» отправляет товар на склад: появляется запись в разделе «Склад», остаток варианта увеличивается."
      />

      <div className="grid grid-cols-3 gap-3">
        <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">Всего</p><p className="text-2xl font-semibold mt-1 text-white">{rows.length}</p></div>
        <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">Получено</p><p className="text-2xl font-semibold mt-1 text-white">{receivedCount}</p></div>
        <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">Обработано</p><p className="text-2xl font-semibold mt-1 text-white">{processedCount}</p></div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {FILTERS.map((f) => (
          <button key={f.id} onClick={() => setFilter(f.id)}
            className={`px-4 py-2 rounded-full text-sm transition-colors ${filter === f.id ? "bg-[#A855F7] text-white" : "bg-[#2C2C2E] text-[#8E8E93] hover:text-white"}`}>
            {f.label}{f.id === "received" && receivedCount > 0 ? ` · ${receivedCount}` : ""}
          </button>
        ))}
        <span className="text-xs text-[#8E8E93] ml-auto">Сумма: {totalAmount.toLocaleString("ru-RU")} ₽</span>
        <Button variant={showForm ? "secondary" : "primary"} onClick={() => setShowForm(!showForm)}>
          <Plus className="w-4 h-4 inline mr-2" />{showForm ? "Скрыть форму" : "Добавить возврат"}
        </Button>
      </div>

      {notice && <p className="rounded-xl bg-[#0F2B1D] border border-[#1E4D35] text-[#00D26A] text-sm p-3">{notice}</p>}
      {error && <p className="rounded-xl bg-[#3A1C1C] text-[#FF6B5E] text-sm p-3">{error}</p>}

      {showForm && (
        <Card className="space-y-3">
          <h3 className="font-medium text-white">Новый возврат</h3>
          <div className="grid grid-cols-2 gap-3">
            <input value={form.order_ref} onChange={(e) => setForm({ ...form, order_ref: e.target.value })} placeholder="Номер заказа / товар" className="field" />
            <input value={form.buyer_name} onChange={(e) => setForm({ ...form, buyer_name: e.target.value })} placeholder="Покупатель" className="field" />
          </div>
          <input value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder="Причина: не подошёл размер, брак…" className="field" />
          {/* Пункт 6.4: возврат привязывается к варианту — «Вернуть на склад»
              увеличит остаток именно этого размера/цвета. Необязательно. */}
          <select value={form.variant_id} onChange={(e) => setForm({ ...form, variant_id: e.target.value })} className="field">
            <option value="">Вариант товара (размер / цвет) — не указан</option>
            {variants.map((v) => (
              <option key={v.id} value={v.id}>
                {productById.get(v.product_id)?.name ?? "Товар"} · {v.size || "—"} / {v.color || "—"} · в наличии {v.quantity} шт
              </option>
            ))}
          </select>
          <div className="flex gap-3 items-center">
            <input value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} placeholder="Сумма, ₽" inputMode="numeric" className="field w-40" />
            <Button variant="primary" onClick={add} disabled={saving}>
              {saving ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : null}Сохранить
            </Button>
          </div>
        </Card>
      )}

      {loading ? <Loading /> : filtered.length ? (
        <div className="space-y-3">
          {filtered.map((row) => (
            <Card key={row.id} className="flex flex-wrap items-center gap-3">
              <div className="flex-1 min-w-52">
                <p className="font-medium text-white">{row.buyer_name}</p>
                <p className="text-sm text-[#8E8E93] mt-1">{row.reason || "Причина не указана"} · заказ {row.order_ref || "—"}</p>
                <p className="text-xs text-[#48484A] mt-1">{new Date(row.created_at).toLocaleDateString("ru-RU")}</p>
              </div>
              <b className="text-white">{(row.amount ?? 0).toLocaleString("ru-RU")} ₽</b>
              {row.status === "received" && (
                <Button variant="secondary" onClick={() => returnToStock(row)} disabled={busyId === row.id} title="Создать запись в «Склад» и отметить обработанным">
                  {busyId === row.id ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Box className="w-4 h-4 inline mr-2" />}
                  Вернуть на склад
                </Button>
              )}
              <select value={row.status} onChange={(e) => changeStatus(row, e.target.value as "received" | "processed")} className="field w-auto" disabled={busyId === row.id}>
                <option value="received">Получен</option>
                <option value="processed">Обработан</option>
              </select>
            </Card>
          ))}
        </div>
      ) : (
        <EmptyState icon={<RotateCcw className="w-10 h-10" />} text={rows.length ? "По выбранному фильтру возвратов нет." : "Возвратов пока нет. Они появятся автоматически при нажатии «Возврат / отказ» в разделе «Заказы»."} />
      )}
    </div>
  );
}
export default ReturnsView;
