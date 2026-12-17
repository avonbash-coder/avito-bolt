import { useCallback, useEffect, useState } from "react";
import { Users2, Loader2, Check, X, Package } from "lucide-react";
import { supabase, type Lead } from "@/lib/db";

type ProductLite = { id: string; name: string };

const statusLabels: Record<Lead["status"], { label: string; cls: string }> = {
  new: { label: "Новый", cls: "bg-[#0F2B1D] text-[#00D26A]" },
  accepted: { label: "Принят", cls: "bg-[#A855F7]/20 text-[#C084FC]" },
  declined: { label: "Отклонён", cls: "bg-[#2C2C2E] text-[#8E8E93]" },
};

function LeadsView({ onOpenProducts }: { onOpenProducts?: () => void }) {
  const [leads, setLeads] = useState<Lead[]>([]);
  const [products, setProducts] = useState<ProductLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const [l, p] = await Promise.all([
      supabase.from("leads").select("*").order("created_at", { ascending: false }).limit(200),
      supabase.from("products").select("id, name"),
    ]);
    if (l.error) setError(`Не удалось загрузить лиды: ${l.error.message}`);
    setLeads(l.data ?? []);
    setProducts(p.data ?? []);
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function setStatus(id: string, status: Lead["status"]) {
    if (updatingId) return;
    const previous = leads;
    setUpdatingId(id);
    setError("");
    setLeads((rows) => rows.map((row) => row.id === id ? { ...row, status } : row));

    const { data, error: updateError } = await supabase
      .from("leads")
      .update({ status })
      .eq("id", id)
      .select("id")
      .maybeSingle();

    if (updateError || !data) {
      setLeads(previous);
      setError(updateError?.message || "Не удалось обновить лид: запись не найдена или нет доступа.");
    }
    setUpdatingId(null);
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-semibold">Лиды</h2>
        <p className="text-[#8E8E93] text-sm mt-1">
          Покупатели, согласившиеся на покупку. «Принять» отмечает лид и показывает переход в «Товары»; «Отклонить» закрывает его.
        </p>
      </div>

      {error && (
        <div className="rounded-xl bg-[#3A1C1C] border border-[#5A2A2A] px-4 py-3 text-sm text-[#FFB4A8]">
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex justify-center py-20 text-[#8E8E93]"><Loader2 className="w-6 h-6 animate-spin" /></div>
      ) : leads.length === 0 ? (
        <div className="bg-[#1C1C1E] rounded-xl border border-dashed border-[#3A3A3C] py-20 flex flex-col items-center text-[#8E8E93]">
          <Users2 className="w-10 h-10 mb-3" />
          <p className="text-sm">Лидов пока нет. Они появятся, когда помощник согласует покупку.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {leads.map((l) => {
            const product = products.find((p) => p.id === l.product_id);
            const busy = updatingId === l.id;
            return (
              <div key={l.id} className="bg-[#1C1C1E] rounded-xl border border-[#2C2C2E] p-4 sm:p-5">
                <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="font-medium">{l.buyer_name}</h3>
                      <span className={`text-[11px] px-2 py-0.5 rounded-full ${statusLabels[l.status].cls}`}>
                        {statusLabels[l.status].label}
                      </span>
                      {product && <span className="text-[11px] text-[#8E8E93]">Товар: {product.name}</span>}
                    </div>

                    <p className="text-sm text-[#C7C7CC] mt-2 whitespace-pre-wrap break-words leading-relaxed">{l.summary}</p>
                    {l.variant_info && <p className="text-sm text-[#8E8E93] mt-1">Вариант: {l.variant_info}</p>}
                    {l.contact && <p className="text-sm text-[#8E8E93] mt-1 break-words">Контакт: {l.contact}</p>}
                    <p className="text-xs text-[#8E8E93] mt-2">{new Date(l.created_at).toLocaleString("ru-RU")}</p>

                    {l.status === "accepted" && (
                      <p className="text-xs text-[#C084FC] mt-2">
                        Лид принят. Теперь создайте объявление в разделе «Товары».
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap gap-2 sm:flex-shrink-0">
                    {l.status === "new" && (
                      <>
                        <button onClick={() => void setStatus(l.id, "accepted")} disabled={busy}
                          className="px-3 py-1.5 bg-[#A855F7] text-white rounded-full text-xs font-medium hover:bg-[#9333EA] disabled:opacity-60 flex items-center gap-1">
                          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />} Принять
                        </button>
                        <button onClick={() => void setStatus(l.id, "declined")} disabled={busy}
                          className="px-3 py-1.5 border border-[#3A3A3C] rounded-full text-xs font-medium text-white hover:bg-[#2C2C2E] disabled:opacity-60 flex items-center gap-1">
                          <X className="w-3.5 h-3.5" /> Отклонить
                        </button>
                      </>
                    )}

                    {l.status === "accepted" && (
                      <>
                        {onOpenProducts && (
                          <button onClick={onOpenProducts}
                            className="px-3 py-1.5 bg-[#A855F7] text-white rounded-full text-xs font-medium hover:bg-[#9333EA] flex items-center gap-1">
                            <Package className="w-3.5 h-3.5" /> Перейти в «Товары»
                          </button>
                        )}
                        <button onClick={() => void setStatus(l.id, "declined")} disabled={busy}
                          className="px-3 py-1.5 border border-[#3A3A3C] rounded-full text-xs font-medium text-white hover:bg-[#2C2C2E] disabled:opacity-60 flex items-center gap-1">
                          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />} Отклонить
                        </button>
                      </>
                    )}

                    {l.status === "declined" && (
                      <button onClick={() => void setStatus(l.id, "accepted")} disabled={busy}
                        className="px-3 py-1.5 bg-[#A855F7] text-white rounded-full text-xs font-medium hover:bg-[#9333EA] disabled:opacity-60 flex items-center gap-1">
                        {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />} Принять
                      </button>
                    )}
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
