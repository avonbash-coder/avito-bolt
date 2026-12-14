import { useCallback, useEffect, useState } from "react";
import { Users2, Loader2, Check, X } from "lucide-react";
import { supabase, type Lead } from "@/lib/db";

type ProductLite = { id: string; name: string };

const statusLabels: Record<Lead["status"], { label: string; cls: string }> = {
  new: { label: "Новый", cls: "bg-emerald-100 text-emerald-800" },
  accepted: { label: "Принят", cls: "bg-blue-100 text-blue-800" },
  declined: { label: "Отклонён", cls: "bg-stone-200 text-stone-600" },
};

function LeadsView() {
  const [leads, setLeads] = useState<Lead[]>([]);
  const [products, setProducts] = useState<ProductLite[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    const [l, p] = await Promise.all([
      supabase.from("leads").select("*").order("created_at", { ascending: false }).limit(200),
      supabase.from("products").select("id, name"),
    ]);
    setLeads(l.data ?? []);
    setProducts(p.data ?? []);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  async function setStatus(id: string, status: Lead["status"]) {
    await supabase.from("leads").update({ status }).eq("id", id);
    load();
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-semibold">Лиды</h2>
        <p className="text-stone-500 text-sm mt-1">
          Покупатели, согласившиеся на покупку. Примите лид — и создайте персональное объявление в разделе «Товары».
        </p>
      </div>

      {loading ? (
        <div className="flex justify-center py-20 text-stone-400"><Loader2 className="w-6 h-6 animate-spin" /></div>
      ) : leads.length === 0 ? (
        <div className="bg-white rounded-xl border border-dashed border-stone-300 py-20 flex flex-col items-center text-stone-400">
          <Users2 className="w-10 h-10 mb-3" />
          <p className="text-sm">Лидов пока нет. Они появятся, когда помощник согласует покупку.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {leads.map((l) => {
            const product = products.find((p) => p.id === l.product_id);
            return (
              <div key={l.id} className="bg-white rounded-xl border border-stone-200 p-5">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="font-medium">{l.buyer_name}</h3>
                      <span className={`text-[11px] px-2 py-0.5 rounded-full ${statusLabels[l.status].cls}`}>
                        {statusLabels[l.status].label}
                      </span>
                      {product && <span className="text-[11px] text-stone-500">Товар: {product.name}</span>}
                    </div>
                    <p className="text-sm text-stone-600 mt-2">{l.summary}</p>
                    {l.contact && <p className="text-sm text-stone-500 mt-1">Контакт: {l.contact}</p>}
                    <p className="text-xs text-stone-400 mt-2">{new Date(l.created_at).toLocaleString("ru-RU")}</p>
                  </div>
                  <div className="flex gap-2 flex-shrink-0">
                    <button onClick={() => setStatus(l.id, "accepted")} title="Принять"
                      className="px-3 py-1.5 bg-emerald-600 text-white rounded-lg text-xs font-medium hover:bg-emerald-700 flex items-center gap-1">
                      <Check className="w-3.5 h-3.5" /> Принять
                    </button>
                    <button onClick={() => setStatus(l.id, "declined")} title="Отклонить"
                      className="px-3 py-1.5 border border-stone-300 rounded-lg text-xs font-medium hover:bg-stone-50 flex items-center gap-1">
                      <X className="w-3.5 h-3.5" /> Отклонить
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default LeadsView;
