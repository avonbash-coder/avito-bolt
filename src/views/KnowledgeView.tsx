import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2, Loader2, Sparkles, X } from "lucide-react";
import { supabase, type KnowledgeItem } from "@/lib/db";

type ProductLite = { id: string; name: string };

function KnowledgeView() {
  const [items, setItems] = useState<KnowledgeItem[]>([]);
  const [products, setProducts] = useState<ProductLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<{ question: string; answer: string; product_id: string | null } | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const [k, p] = await Promise.all([
      supabase.from("knowledge_items").select("*").order("created_at", { ascending: false }).limit(200),
      supabase.from("products").select("id, name").order("name"),
    ]);
    setItems(k.data ?? []);
    setProducts(p.data ?? []);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  async function save() {
    if (!editing || !editing.question.trim() || !editing.answer.trim()) return;
    setSaving(true);
    await supabase.from("knowledge_items").insert({
      question: editing.question.trim(),
      answer: editing.answer.trim(),
      product_id: editing.product_id,
    });
    setSaving(false);
    setEditing(null);
    load();
  }

  async function remove(id: string) {
    await supabase.from("knowledge_items").delete().eq("id", id);
    load();
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-semibold">База знаний</h2>
          <p className="text-[#8E8E93] text-sm mt-1">
            Вопросы и ответы, на которых обучается помощник. Общие — для всех товаров, или привяжите к конкретному товару.
          </p>
        </div>
        <button onClick={() => setEditing({ question: "", answer: "", product_id: null })}
          className="flex items-center gap-2 px-4 py-2 bg-[#A855F7] text-white rounded-full hover:bg-[#9333EA] text-sm font-medium">
          <Plus className="w-4 h-4" /> Добавить вопрос
        </button>
      </div>

      {loading ? (
        <div className="flex justify-center py-20 text-[#8E8E93]"><Loader2 className="w-6 h-6 animate-spin" /></div>
      ) : items.length === 0 ? (
        <div className="bg-[#1C1C1E] rounded-xl border border-dashed border-[#3A3A3C] py-20 flex flex-col items-center text-[#8E8E93]">
          <Sparkles className="w-10 h-10 mb-3" />
          <p className="text-sm">Добавьте типовые вопросы: «Есть ли в наличии?», «Какие размеры?», «Как стирать?»</p>
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {items.map((k) => {
            const product = products.find((p) => p.id === k.product_id);
            return (
              <div key={k.id} className="bg-[#1C1C1E] rounded-xl border border-[#2C2C2E] p-5">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-sm font-medium text-[#00D26A]">{k.question}</p>
                  <button onClick={() => remove(k.id)}><Trash2 className="w-4 h-4 text-[#48484A] hover:text-[#FF3B30]" /></button>
                </div>
                <p className="text-sm text-[#8E8E93] mt-2">{k.answer}</p>
                <p className="text-[11px] text-[#8E8E93] mt-3">
                  {product ? `Товар: ${product.name}` : "Общий вопрос"}
                </p>
              </div>
            );
          })}
        </div>
      )}

      {editing && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50" onClick={() => setEditing(null)}>
          <div className="bg-[#1C1C1E] rounded-xl max-w-md w-full p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-between items-center">
              <h3 className="font-semibold text-lg">Новый вопрос</h3>
              <button onClick={() => setEditing(null)}><X className="w-5 h-5 text-[#8E8E93]" /></button>
            </div>
            <input value={editing.question} onChange={(e) => setEditing({ ...editing, question: e.target.value })}
              placeholder="Вопрос покупателя, напр. «Полезет ли на рост 98?»"
              className="field w-full" />
            <textarea value={editing.answer} onChange={(e) => setEditing({ ...editing, answer: e.target.value })}
              placeholder="Ответ помощника"
              className="field w-full min-h-28" />
            <select value={editing.product_id ?? ""} onChange={(e) => setEditing({ ...editing, product_id: e.target.value || null })}
              className="field w-full text-[#8E8E93]">
              <option value="">Общий (для всех товаров)</option>
              {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <button onClick={save} disabled={saving}
              className="w-full px-4 py-2 bg-[#A855F7] text-white rounded-full text-sm font-medium hover:bg-[#9333EA] disabled:opacity-50 flex justify-center">
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : "Сохранить"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default KnowledgeView;
