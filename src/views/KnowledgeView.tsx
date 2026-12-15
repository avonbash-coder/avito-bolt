import { useCallback, useEffect, useState } from "react";
import { GraduationCap, Info, Loader2, Pencil, Plus, Sparkles, Trash2, X } from "lucide-react";
import { supabase, type KnowledgeItem } from "@/lib/db";
import { Card } from "@/components/ui";

type ProductLite = { id: string; name: string };
type Draft = { id: string | null; question: string; answer: string; product_id: string | null };

function KnowledgeView() {
  const [items, setItems] = useState<KnowledgeItem[]>([]);
  const [products, setProducts] = useState<ProductLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Draft | null>(null);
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
    if (editing.id) {
      await supabase.from("knowledge_items").update({
        question: editing.question.trim(),
        answer: editing.answer.trim(),
        product_id: editing.product_id,
      }).eq("id", editing.id);
    } else {
      await supabase.from("knowledge_items").insert({
        question: editing.question.trim(),
        answer: editing.answer.trim(),
        product_id: editing.product_id,
        // без source: колонка с DEFAULT 'manual' проставит источник сама
      });
    }
    setSaving(false);
    setEditing(null);
    load();
  }

  async function remove(id: string) {
    await supabase.from("knowledge_items").delete().eq("id", id);
    load();
  }

  // Разделение на ручные и выученные из чатов. Пока миграция с колонкой source
  // не применена, все записи попадают в ручные (source отсутствует → undefined).
  const learned = items.filter((k) => k.source === "chat");
  const manual = items.filter((k) => k.source !== "chat");

  function knowledgeCard(k: KnowledgeItem) {
    const product = products.find((p) => p.id === k.product_id);
    return (
      <div key={k.id} className="bg-[#1C1C1E] rounded-xl border border-[#2C2C2E] p-5">
        <div className="flex items-start justify-between gap-2">
          <p className="text-sm font-medium text-[#00D26A]">{k.question}</p>
          <div className="flex items-center gap-2 shrink-0">
            <button onClick={() => setEditing({ id: k.id, question: k.question, answer: k.answer, product_id: k.product_id })}
              title="Редактировать" aria-label="Редактировать">
              <Pencil className="w-4 h-4 text-[#48484A] hover:text-[#A855F7]" />
            </button>
            <button onClick={() => remove(k.id)} title="Удалить" aria-label="Удалить">
              <Trash2 className="w-4 h-4 text-[#48484A] hover:text-[#FF3B30]" />
            </button>
          </div>
        </div>
        <p className="text-sm text-[#8E8E93] mt-2">{k.answer}</p>
        <p className="text-[11px] text-[#8E8E93] mt-3">
          {product ? `Товар: ${product.name}` : "Общий вопрос"}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-semibold text-white">База знаний</h2>
          <p className="text-[#8E8E93] text-sm mt-1">
            Вопросы и ответы, на которых обучается помощник. Общие — для всех товаров, или привяжите к конкретному товару.
          </p>
        </div>
        <button onClick={() => setEditing({ id: null, question: "", answer: "", product_id: null })}
          className="flex items-center gap-2 px-4 py-2 bg-[#A855F7] text-white rounded-full hover:bg-[#9333EA] text-sm font-medium shrink-0">
          <Plus className="w-4 h-4" /> Добавить
        </button>
      </div>

      <Card className="flex gap-3">
        <Info className="w-5 h-5 text-[#A855F7] shrink-0" />
        <div>
          <p className="font-medium text-white">Как ИИ отвечает покупателям</p>
          <p className="text-sm text-[#8E8E93] mt-1">
            Edge-функция ai-chat собирает ответ из трёх источников: эти пары «вопрос — ответ»,
            системный промпт и стиль общения из «Настроек» (system_prompt / reply_style),
            а также шаблоны быстрых ответов reply_templates из чатов. Всё, что вы сохраняете
            через «✨ Обучить ИИ этому ответу?», попадает в блок ниже и используется автоматически.
          </p>
        </div>
      </Card>

      {loading ? (
        <div className="flex justify-center py-20 text-[#8E8E93]"><Loader2 className="w-6 h-6 animate-spin" /></div>
      ) : items.length === 0 ? (
        <div className="bg-[#1C1C1E] rounded-xl border border-dashed border-[#3A3A3C] py-20 flex flex-col items-center text-[#8E8E93]">
          <Sparkles className="w-10 h-10 mb-3" />
          <p className="text-sm">Добавьте типовые вопросы: «Есть ли в наличии?», «Какие размеры?», «Как стирать?»</p>
        </div>
      ) : (
        <>
          <div className="space-y-3">
            <h3 className="text-sm font-medium text-white px-1">Мои вопросы-ответы <span className="text-[#8E8E93] font-normal">({manual.length})</span></h3>
            {manual.length ? (
              <div className="grid gap-3 md:grid-cols-2">{manual.map(knowledgeCard)}</div>
            ) : (
              <p className="text-sm text-[#8E8E93] px-1">Ручных пар пока нет — добавьте первую кнопкой «Добавить».</p>
            )}
          </div>
          <div className="space-y-3">
            <h3 className="text-sm font-medium text-white px-1 flex items-center gap-2">
              <GraduationCap className="w-4 h-4 text-[#A855F7]" />
              Выученные ответы из чатов <span className="text-[#8E8E93] font-normal">({learned.length})</span>
            </h3>
            <p className="text-xs text-[#8E8E93] px-1">
              Пары, сохранённые через карточку «✨ Обучить ИИ этому ответу?» после ручного ответа покупателю.
            </p>
            {learned.length ? (
              <div className="grid gap-3 md:grid-cols-2">{learned.map(knowledgeCard)}</div>
            ) : (
              <p className="text-sm text-[#8E8E93] px-1">Пока ничего не выучено: ответьте покупателю вручную в «Чатах» и нажмите «Да, сохранить» на карточке обучения.</p>
            )}
          </div>
        </>
      )}

      {editing && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50" onClick={() => setEditing(null)}>
          <div className="bg-[#1C1C1E] rounded-xl max-w-md w-full p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-between items-center">
              <h3 className="font-semibold text-lg text-white">{editing.id ? "Редактировать вопрос" : "Новый вопрос"}</h3>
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
            <button onClick={save} disabled={saving || !editing.question.trim() || !editing.answer.trim()}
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
