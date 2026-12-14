import { useCallback, useEffect, useState } from "react";
import { Package, Plus, Trash2, Wand2, Loader2, X } from "lucide-react";
import { supabase, type Product, type ProductVariant } from "@/lib/db";
import { generateListing } from "@/lib/api";

function ProductsView() {
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<ProductVariant[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [price, setPrice] = useState("");
  const [genFor, setGenFor] = useState<Product | null>(null);
  const [genLoading, setGenLoading] = useState(false);
  const [genError, setGenError] = useState("");
  const [genResult, setGenResult] = useState<{ title: string; body: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const [p, v] = await Promise.all([
      supabase.from("products").select("*").order("created_at", { ascending: false }),
      supabase.from("product_variants").select("*").order("size"),
    ]);
    setProducts(p.data ?? []);
    setVariants(v.data ?? []);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  async function addProduct() {
    if (!name.trim()) return;
    const { data, error } = await supabase
      .from("products")
      .insert({ name: name.trim(), description: description.trim(), base_price: Number(price) || 0 })
      .select()
      .maybeSingle();
    if (error || !data) return;
    setName(""); setDescription(""); setPrice(""); setShowForm(false);
    load();
  }

  async function deleteProduct(id: string) {
    await supabase.from("products").delete().eq("id", id);
    load();
  }

  async function addVariant(productId: string) {
    await supabase.from("product_variants").insert({ product_id: productId, size: "", color: "", quantity: 1 });
    load();
  }

  async function updateVariant(id: string, patch: Partial<ProductVariant>) {
    await supabase.from("product_variants").update(patch).eq("id", id);
    load();
  }

  async function deleteVariant(id: string) {
    await supabase.from("product_variants").delete().eq("id", id);
    load();
  }

  async function runGenerate(product: Product) {
    setGenFor(product); setGenLoading(true); setGenError(""); setGenResult(null);
    try {
      const result = await generateListing(product.id);
      setGenResult(result);
    } catch (e) {
      setGenError(e instanceof Error ? e.message : "Не удалось сгенерировать объявление");
    } finally {
      setGenLoading(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-semibold">Товары</h2>
          <p className="text-stone-500 text-sm mt-1">Ваши товары, размеры, расцветки и наличие</p>
        </div>
        <button
          onClick={() => setShowForm(true)}
          className="flex items-center gap-2 px-4 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 transition-colors text-sm font-medium"
        >
          <Plus className="w-4 h-4" /> Добавить товар
        </button>
      </div>

      {showForm && (
        <div className="bg-white rounded-xl border border-stone-200 p-5 space-y-3">
          <div className="flex justify-between items-center">
            <h3 className="font-medium">Новый товар</h3>
            <button onClick={() => setShowForm(false)}><X className="w-4 h-4 text-stone-400" /></button>
          </div>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Название, напр. Детские трусики хлопок"
            className="w-full border border-stone-300 rounded-lg px-3 py-2 text-sm" />
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Описание: материал, особенности ухода и т.д."
            className="w-full border border-stone-300 rounded-lg px-3 py-2 text-sm min-h-20" />
          <input value={price} onChange={(e) => setPrice(e.target.value)} placeholder="Цена, руб." type="number"
            className="w-full border border-stone-300 rounded-lg px-3 py-2 text-sm" />
          <button onClick={addProduct} className="px-4 py-2 bg-stone-900 text-white rounded-lg text-sm font-medium hover:bg-stone-800">
            Сохранить
          </button>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-20 text-stone-400">
          <Loader2 className="w-6 h-6 animate-spin" />
        </div>
      ) : products.length === 0 ? (
        <div className="bg-white rounded-xl border border-dashed border-stone-300 py-20 flex flex-col items-center text-stone-400">
          <Package className="w-10 h-10 mb-3" />
          <p className="text-sm">Пока нет товаров. Добавьте первый товар.</p>
        </div>
      ) : (
        <div className="space-y-4">
          {products.map((p) => {
            const pv = variants.filter((v) => v.product_id === p.id);
            return (
              <div key={p.id} className="bg-white rounded-xl border border-stone-200 overflow-hidden">
                <div className="p-5 flex items-start justify-between gap-4">
                  <div>
                    <h3 className="font-medium text-lg">{p.name}</h3>
                    {p.description && <p className="text-sm text-stone-500 mt-1">{p.description}</p>}
                    <p className="text-sm font-medium text-emerald-700 mt-2">{p.base_price} руб</p>
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => runGenerate(p)} title="Сгенерировать объявление"
                      className="flex items-center gap-1.5 px-3 py-1.5 border border-stone-300 rounded-lg text-sm hover:bg-stone-50">
                      <Wand2 className="w-4 h-4" /> Объявление
                    </button>
                    <button onClick={() => addVariant(p.id)} title="Добавить вариант"
                      className="px-3 py-1.5 border border-stone-300 rounded-lg text-sm hover:bg-stone-50">
                      <Plus className="w-4 h-4" />
                    </button>
                    <button onClick={() => deleteProduct(p.id)} title="Удалить"
                      className="px-3 py-1.5 border border-red-200 text-red-600 rounded-lg text-sm hover:bg-red-50">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {pv.length > 0 && (
                  <div className="border-t border-stone-100 bg-stone-50 p-4">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left text-stone-500 text-xs">
                          <th className="pb-2 font-medium">Размер</th>
                          <th className="pb-2 font-medium">Цвет</th>
                          <th className="pb-2 font-medium">Кол-во</th>
                          <th className="pb-2 font-medium">Цена</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {pv.map((v) => (
                          <tr key={v.id}>
                            <td className="py-1 pr-2">
                              <input defaultValue={v.size} onBlur={(e) => updateVariant(v.id, { size: e.target.value })}
                                placeholder="—" className="w-20 border border-stone-200 rounded px-2 py-1" />
                            </td>
                            <td className="py-1 pr-2">
                              <input defaultValue={v.color} onBlur={(e) => updateVariant(v.id, { color: e.target.value })}
                                placeholder="—" className="w-28 border border-stone-200 rounded px-2 py-1" />
                            </td>
                            <td className="py-1 pr-2">
                              <input type="number" defaultValue={v.quantity} onBlur={(e) => updateVariant(v.id, { quantity: Number(e.target.value) || 0 })}
                                className="w-16 border border-stone-200 rounded px-2 py-1" />
                            </td>
                            <td className="py-1 pr-2">
                              <input type="number" defaultValue={v.price ?? p.base_price} onBlur={(e) => updateVariant(v.id, { price: Number(e.target.value) || null })}
                                className="w-24 border border-stone-200 rounded px-2 py-1" />
                            </td>
                            <td className="py-1 text-right">
                              <button onClick={() => deleteVariant(v.id)}><Trash2 className="w-4 h-4 text-stone-300 hover:text-red-500" /></button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {(genFor || genResult) && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50" onClick={() => { setGenFor(null); setGenResult(null); }}>
          <div className="bg-white rounded-xl max-w-lg w-full p-6 max-h-[80vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-between items-center mb-4">
              <h3 className="font-semibold text-lg">Персональное объявление</h3>
              <button onClick={() => { setGenFor(null); setGenResult(null); }}><X className="w-5 h-5 text-stone-400" /></button>
            </div>
            {genLoading && (
              <div className="flex flex-col items-center py-10 text-stone-500">
                <Loader2 className="w-8 h-8 animate-spin mb-3" />
                <p className="text-sm">ИИ составляет объявление…</p>
              </div>
            )}
            {genError && <p className="text-red-600 text-sm bg-red-50 rounded-lg p-3">{genError}</p>}
            {genResult && (
              <div className="space-y-4">
                <div>
                  <p className="text-xs text-stone-500 mb-1">Заголовок</p>
                  <div className="bg-stone-50 rounded-lg p-3 text-sm font-medium">{genResult.title}</div>
                </div>
                <div>
                  <p className="text-xs text-stone-500 mb-1">Текст</p>
                  <div className="bg-stone-50 rounded-lg p-3 text-sm whitespace-pre-wrap">{genResult.body}</div>
                </div>
                <button
                  onClick={() => { navigator.clipboard.writeText(`${genResult.title}\n\n${genResult.body}`); }}
                  className="px-4 py-2 bg-stone-900 text-white rounded-lg text-sm font-medium hover:bg-stone-800"
                >
                  Скопировать
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default ProductsView;
