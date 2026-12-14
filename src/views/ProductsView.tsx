import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Package, Plus, Trash2, Wand2, Loader2, X } from "lucide-react";
import { supabase, type Product, type ProductVariant } from "@/lib/db";
import { generateListing, ApiError } from "@/lib/api";
import { Button, Card, Loading, PageHeader } from "@/components/ui";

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
  const [copied, setCopied] = useState(false);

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
    setGenFor(product); setGenLoading(true); setGenError(""); setGenResult(null); setCopied(false);
    try {
      const result = await generateListing(product.id);
      setGenResult(result);
    } catch (e) {
      setGenError(e instanceof ApiError && e.hint ? e.hint : e instanceof Error ? e.message : "Не удалось сгенерировать объявление");
    } finally {
      setGenLoading(false);
    }
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title="Товары и варианты"
        subtitle="Ваши товары, размеры, расцветки и наличие — база для склада, чатов и генерации объявлений."
        actions={<Button variant={showForm ? "secondary" : "primary"} onClick={() => setShowForm(!showForm)}><Plus className="w-4 h-4 inline mr-2" />{showForm ? "Скрыть форму" : "Добавить товар"}</Button>}
      />

      {showForm && (
        <Card className="space-y-3">
          <div className="flex justify-between items-center">
            <h3 className="font-medium text-white">Новый товар</h3>
            <button onClick={() => setShowForm(false)}><X className="w-4 h-4 text-[#8E8E93]" /></button>
          </div>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Название, напр. Детские трусики хлопок" className="field" />
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Описание: материал, особенности ухода и т.д." className="field min-h-20" />
          <input value={price} onChange={(e) => setPrice(e.target.value)} placeholder="Цена, руб." type="number" className="field w-48" />
          <Button variant="primary" onClick={addProduct}>Сохранить</Button>
        </Card>
      )}

      {loading ? (
        <Loading />
      ) : products.length === 0 ? (
        <Card className="py-16 flex flex-col items-center text-[#8E8E93]">
          <Package className="w-10 h-10 mb-3" />
          <p className="text-sm">Пока нет товаров. Добавьте первый товар.</p>
        </Card>
      ) : (
        <div className="space-y-4">
          {products.map((p) => {
            const pv = variants.filter((v) => v.product_id === p.id);
            return (
              <Card key={p.id} className="p-0 overflow-hidden">
                <div className="p-5 flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <h3 className="font-medium text-lg text-white">{p.name}</h3>
                    {p.description && <p className="text-sm text-[#8E8E93] mt-1">{p.description}</p>}
                    <p className="text-sm font-medium text-[#00D26A] mt-2">{p.base_price.toLocaleString("ru-RU")} ₽</p>
                  </div>
                  <div className="flex gap-2 shrink-0">
                    <Button variant="secondary" onClick={() => runGenerate(p)} title="Сгенерировать объявление"><Wand2 className="w-4 h-4 inline mr-2" />Объявление</Button>
                    <Button variant="secondary" onClick={() => addVariant(p.id)} title="Добавить вариант"><Plus className="w-4 h-4" /></Button>
                    <Button variant="danger" onClick={() => deleteProduct(p.id)} title="Удалить"><Trash2 className="w-4 h-4" /></Button>
                  </div>
                </div>

                {pv.length > 0 && (
                  <div className="border-t border-[#2C2C2E] bg-[#141416] p-4 overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left text-[#8E8E93] text-xs">
                          <th className="pb-2 font-medium pr-2">Размер</th>
                          <th className="pb-2 font-medium pr-2">Цвет</th>
                          <th className="pb-2 font-medium pr-2">Кол-во</th>
                          <th className="pb-2 font-medium pr-2">Цена</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {pv.map((v) => (
                          <tr key={v.id}>
                            <td className="py-1 pr-2">
                              <input defaultValue={v.size} onBlur={(e) => updateVariant(v.id, { size: e.target.value })}
                                placeholder="—" className="field w-20" />
                            </td>
                            <td className="py-1 pr-2">
                              <input defaultValue={v.color} onBlur={(e) => updateVariant(v.id, { color: e.target.value })}
                                placeholder="—" className="field w-28" />
                            </td>
                            <td className="py-1 pr-2">
                              <input type="number" defaultValue={v.quantity} onBlur={(e) => updateVariant(v.id, { quantity: Number(e.target.value) || 0 })}
                                className={`field w-16 ${v.quantity === 0 ? "border-[#FF3B30]" : ""}`} />
                            </td>
                            <td className="py-1 pr-2">
                              <input type="number" defaultValue={v.price ?? p.base_price} onBlur={(e) => updateVariant(v.id, { price: Number(e.target.value) || null })}
                                className="field w-24" />
                            </td>
                            <td className="py-1 text-right">
                              <button onClick={() => deleteVariant(v.id)}><Trash2 className="w-4 h-4 text-[#48484A] hover:text-[#FF3B30]" /></button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}

      {(genFor || genResult) && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50" onClick={() => { setGenFor(null); setGenResult(null); }}>
          <div className="bg-[#1C1C1E] rounded-2xl max-w-lg w-full p-6 max-h-[80vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-between items-center mb-4">
              <h3 className="font-semibold text-lg text-white">Персональное объявление</h3>
              <button onClick={() => { setGenFor(null); setGenResult(null); }}><X className="w-5 h-5 text-[#8E8E93]" /></button>
            </div>
            {genLoading && (
              <div className="flex flex-col items-center py-10 text-[#8E8E93]">
                <Loader2 className="w-8 h-8 animate-spin mb-3" />
                <p className="text-sm">ИИ составляет объявление…</p>
              </div>
            )}
            {genError && <p className="text-[#FF6B5E] text-sm bg-[#3A1C1C] rounded-lg p-3">{genError}</p>}
            {genResult && (
              <div className="space-y-4">
                <div>
                  <p className="text-xs text-[#8E8E93] mb-1">Заголовок</p>
                  <div className="bg-[#2C2C2E] rounded-lg p-3 text-sm font-medium text-white">{genResult.title}</div>
                </div>
                <div>
                  <p className="text-xs text-[#8E8E93] mb-1">Текст</p>
                  <div className="bg-[#2C2C2E] rounded-lg p-3 text-sm whitespace-pre-wrap text-white">{genResult.body}</div>
                </div>
                <Button variant="primary" onClick={() => { navigator.clipboard.writeText(`${genResult.title}\n\n${genResult.body}`); setCopied(true); setTimeout(() => setCopied(false), 2000); }}>
                  {copied ? <Check className="w-4 h-4 inline mr-2" /> : <Copy className="w-4 h-4 inline mr-2" />}{copied ? "Скопировано" : "Скопировать"}
                </Button>
                <p className="text-xs text-[#8E8E93]">Создание объявлений через API Авито закрыто — опубликуйте текст вручную.</p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default ProductsView;
